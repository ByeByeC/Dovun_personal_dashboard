import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assertPrivateFile } from '../test/private-file.mjs';
import { PassThrough } from 'node:stream';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from './app.js';
import { createOwnerBootstrapToken, registerDesktopLogin, resetLoginRateLimiter } from './application/security.js';
import { prisma } from './infrastructure/prisma.js';
import { connectDesktopLogin, developmentLoginFile } from './desktop-login.js';

const path = '/api/v1/auth/session';
const origin = 'http://127.0.0.1:47317';
const ticket = () => randomBytes(32).toString('hex');
const login = (bootstrapToken: string, from = origin) => request(app).post(path).set('Origin', from).send({ bootstrapToken });

beforeEach(() => {
  vi.stubEnv('DOVUN_PACKAGED', '1');
  vi.stubEnv('DOVUN_SERVER_MODE', '0');
  vi.stubEnv('CLIENT_ORIGIN', origin);
  resetLoginRateLimiter();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetLoginRateLimiter();
});

it('accepts only the newest pipe ticket once, with no secret on the diagnostic stream', async () => {
  const input = new PassThrough(), output = new PassThrough();
  const pipe = connectDesktopLogin(input, output);
  const first = ticket(), next = ticket();
  input.write('dovun-login 1 ' + first + '\ndovun-login 2 malformed\n');
  input.write('dovun-login 2 ' + next + '\ndovun-login 1 ' + first + '\n');
  input.end();
  expect(output.read()?.toString() === 'dovun-login-ready 1\ndovun-login-ready 2\n').toBe(true);
  pipe?.close();
  expect((await login(first)).status).toBe(401);
  expect((await login(next, 'https://unrelated.invalid')).status).toBe(403);
  const exchanges = await Promise.all([login(next), login(next)]);
  expect(exchanges.map(r => r.status).sort()).toEqual([200, 401]);
  const ok = exchanges.find(r => r.status === 200)!;
  expect(Boolean(ok.headers['set-cookie']?.[0]?.includes('HttpOnly'))).toBe(true);
  expect(JSON.stringify(ok.body).includes(next)).toBe(false);
});

it('an expired session can be renewed for the same owner only with a fresh ticket', async () => {
  const first = ticket();
  registerDesktopLogin(first);
  const session = await login(first);
  expect(session.status).toBe(200);
  const cookie = session.headers['set-cookie'][0].split(';')[0];
  const read = () => request(app).get(path).set('Cookie', cookie);
  expect((await read()).body.data.authenticated).toBe(true);
  await prisma.localSession.updateMany({ data: { expiresAt: new Date(0).toISOString() } });
  expect((await read()).body.data.authenticated).toBe(false);
  expect((await login(first)).status).toBe(401);
  const next = ticket();
  registerDesktopLogin(next);
  const resumed = await login(next);
  expect(resumed.body.data.actor.id).toBe(session.body.data.actor.id);
  expect(resumed.body.data.csrfToken !== session.body.data.csrfToken).toBe(true);
});

it('expires after twenty seconds and ignores browser launch markers and source credentials', async () => {
  const value = ticket();
  registerDesktopLogin(value);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_000);
  expect((await login(value)).status).toBe(401);
  expect((await login(createOwnerBootstrapToken())).status).toBe(401);
  const browser = await request(app).get(path + '?launcher=1').set('X-Dovun-Desktop', '1');
  expect(browser.body.data.authenticated).toBe(false);
  expect(browser.headers['set-cookie']).toBeUndefined();
  expect((await login(ticket())).status).toBe(401);
  expect(() => developmentLoginFile(origin)).toThrow();
});

it('rejects the desktop pipe and bootstrap exchange on a server', async () => {
  const value = ticket();
  registerDesktopLogin(value);
  vi.stubEnv('DOVUN_SERVER_MODE', '1');
  expect(connectDesktopLogin(new PassThrough(), new PassThrough())).toBeUndefined();
  expect(registerDesktopLogin(ticket())).toBe(false);
  expect((await login(value)).status).toBe(401);
  expect(() => developmentLoginFile(origin)).toThrow();
});

it('keeps the development link in a private, one-use file only in source mode', async () => {
  vi.stubEnv('DOVUN_PACKAGED', '0');
  expect(registerDesktopLogin(ticket())).toBe(false);
  const file = developmentLoginFile(origin);
  assertPrivateFile(file);
  const value = new URL(readFileSync(file, 'utf8')).hash.slice('#owner-token='.length);
  expect((await login(value)).status).toBe(200);
  expect((await login(value)).status).toBe(401);
});
