import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { expressMemoryHttp } from '../test/express-memory-http.mjs';
import { app } from './app.js';
import { markReplicaRequest } from './application/replica-identity.js';
import { registerDesktopLogin } from './application/security.js';
import { SettingsService } from './application/settings.js';
import { prisma } from './infrastructure/prisma.js';

const dir = mkdtempSync(join(tmpdir(), 'desktop-question-'));
const path = '/api/v1/desktop/tasks/example/question';
const http = (method: string, route: string, body?: unknown, headers?: Record<string, string>) =>
  expressMemoryHttp(app, method, route, body, headers);
let auth: Record<string, string>;
const payloads: Array<{ messages: Array<{ role: string; content: string }> }> = [];

beforeAll(async () => {
  vi.stubEnv('DOVUN_DATA_DIR', dir);
  vi.stubEnv('DOVUN_PACKAGED', '1');
  vi.stubEnv('DOVUN_SERVER_MODE', '0');
  vi.stubEnv('DOVUN_SYNC_URL', '');
  vi.stubEnv('DOVUN_SYNC_TOKEN', '');
  vi.stubEnv('CLIENT_ORIGIN', 'http://localhost');
  // Only the synthetic payload is observed, never request headers or diagnostics.
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    payloads.push(JSON.parse(String(init.body)));
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"fixture reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  });
  const bootstrapToken = randomBytes(32).toString('hex');
  expect(registerDesktopLogin(bootstrapToken)).toBe(true);
  const response = await http('POST', '/api/v1/auth/session', { bootstrapToken });
  expect(response.status).toBe(200);
  auth = { cookie: (response.headers['set-cookie'] as string[])[0].split(';')[0], 'x-csrf-token': response.body.data.csrfToken };
  await prisma.task.create({ data: { id: 'example', title: 'Example task', description: 'all notes are excluded unless explicitly supplied' } });
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

test('only a packaged local owner in an unbound workspace may read or ask', async () => {
  const relayed = express();
  relayed.use((req, _res, next) => { markReplicaRequest(req); next(); });
  relayed.use(app);
  for (const method of ['GET', 'POST']) {
    expect((await http(method, path)).status).toBe(401);
    expect((await expressMemoryHttp(relayed, method, path)).status).toBe(403);
    for (const [key, value, original] of [['DOVUN_PACKAGED', '0', '1'], ['DOVUN_SERVER_MODE', '1', '0']]) {
      vi.stubEnv(key, value);
      expect((await http(method, path, undefined, auth)).status).toBe(403);
      vi.stubEnv(key, original);
    }
    const file = join(dir, 'sync-device.json');
    writeFileSync(file, '{}');
    expect((await http(method, path, undefined, auth)).status).toBe(409);
    rmSync(file);
  }
  expect(payloads).toHaveLength(0);
});

test('a subscription-only profile requires an explicit choice, sends no tools and cannot silently change the account', async () => {
  const settings = new SettingsService();
  const profile = {
    source: 'kimi-code' as const, name: 'Fixture', baseUrl: 'https://api.kimi.com/coding/v1',
    model: 'kimi-for-coding', apiKey: 'sk-kimi-' + randomBytes(20).toString('hex'),
  };
  const testConnection = vi.fn(async () => {});
  const saved = await settings.saveProfile(profile, testConnection);
  expect(testConnection).not.toHaveBeenCalled();
  const read = await http('GET', path, undefined, auth);
  expect(read.status).toBe(200);
  expect(read.headers['cache-control']).toBe('no-store');
  expect(read.text).not.toMatch(/apiKey|sk-kimi-|accountProof/i);
  const { target, subscriptions, workspaceId } = read.body.data;
  expect(target).toBeNull();
  expect(subscriptions).toHaveLength(1);
  const headers = { ...auth, 'x-dovun-workspace-id': workspaceId };
  const input = { title: 'Synthetic draft', notes: 'Only this note', question: 'What is next?' };
  expect((await http('POST', path, input, headers)).status).toBe(400);
  expect(payloads).toHaveLength(0);
  const send = () => http('POST', path, { ...input, target: subscriptions[0] }, headers);
  const result = await send();
  expect(result.status).toBe(200);
  expect(result.body.data.answer).toBe('fixture reply');
  expect(payloads).toHaveLength(1);
  expect(payloads[0]).not.toHaveProperty('tools');
  expect(payloads[0]).not.toHaveProperty('tool_choice');
  expect(payloads[0].messages.map(message => message.role)).toEqual(['system', 'user']);
  expect(JSON.parse(payloads[0].messages[1].content)).toEqual(input);
  expect(JSON.stringify(payloads)).not.toContain('all notes are excluded');
  await settings.saveProfile({ ...profile, profileId: saved.profiles[0].id, name: 'Replacement' }, testConnection);
  expect((await send()).status).toBe(409);
  expect(payloads).toHaveLength(1);
});
