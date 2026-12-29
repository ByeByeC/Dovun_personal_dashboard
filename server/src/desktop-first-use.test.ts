import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { app } from './app.js';
import { registerDesktopLogin } from './application/security.js';
import { prisma } from './infrastructure/prisma.js';

const dir = mkdtempSync(join(tmpdir(), 'desktop-first-use-'));
const path = '/api/v1/desktop/first-use';
const times = { createdAt: '2026-12-01T08:00:00.000Z', updatedAt: '2026-12-01T08:00:00.000Z' };
let cookie: string;

beforeAll(async () => {
  vi.stubEnv('DOVUN_DATA_DIR', dir);
  vi.stubEnv('DOVUN_PACKAGED', '1');
  vi.stubEnv('DOVUN_SERVER_MODE', '0');
  vi.stubEnv('DOVUN_SYNC_URL', '');
  vi.stubEnv('DOVUN_SYNC_TOKEN', '');
  vi.stubEnv('CLIENT_ORIGIN', 'http://127.0.0.1');
  const bootstrapToken = randomBytes(32).toString('hex');
  expect(registerDesktopLogin(bootstrapToken)).toBe(true);
  const response = await request(app).post('/api/v1/auth/session').send({ bootstrapToken }).expect(200);
  cookie = (response.headers['set-cookie'] as unknown as string[])[0].split(';')[0];
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function check(eligible: boolean) {
  const response = await request(app).get(path).set('Cookie', cookie).expect(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.body).toEqual({ data: { eligible }, error: null });
}

test('only the local packaged owner can see a first-use hint', async () => {
  await request(app).get(path).expect(401);
  await check(true);
  vi.stubEnv('DOVUN_PACKAGED', '0');
  await check(false);
  vi.stubEnv('DOVUN_PACKAGED', '1');
  vi.stubEnv('DOVUN_SERVER_MODE', '1');
  await check(false);
  vi.stubEnv('DOVUN_SERVER_MODE', '0');
  expect(await prisma.task.count()).toBe(0);
  expect(await prisma.syncWorkspace.count()).toBe(0);
});

test('desktop and sync configuration suppress the hint even when no tasks were synced', async () => {
  mkdirSync(join(dir, 'node'));
  for (const file of ['sync-device.json', 'node/config.json', '.dovun-migration.json']) {
    const marker = join(dir, file);
    writeFileSync(marker, '{}');
    await check(false);
    expect(readFileSync(marker, 'utf8')).toBe('{}');
    rmSync(marker);
  }
  vi.stubEnv('DOVUN_SYNC_URL', 'https://example.invalid');
  await check(false);
  vi.stubEnv('DOVUN_SYNC_URL', '');
  await check(true);
});

test('today can be empty in an existing workspace and reading eligibility preserves the records', async () => {
  const task = await prisma.task.create({ data: { title: '未安排', ...times } });
  await check(false);
  expect(await prisma.task.delete({ where: { id: task.id } })).toEqual(task);
  const doc = await prisma.material.create({ data: { title: '已归档', kind: 'note', archivedAt: times.createdAt, ...times } });
  await check(false);
  expect(await prisma.material.delete({ where: { id: doc.id } })).toEqual(doc);
  const rule = await prisma.reviewRule.create({ data: { name: '复盘', frequency: 'daily', timeOfDay: '19:00', timeZone: 'Asia/Shanghai', enabled: true, ...times } });
  await check(false);
  expect(await prisma.reviewRule.delete({ where: { id: rule.id } })).toEqual(rule);
  await check(true);
});

test('default library and scheduler rows do not hide first use but a changed setting does', async () => {
  const root = await prisma.libraryFolder.create({ data: { id: 'migration-library-root-v1', name: '资料', normalizedName: '资料', ...times } });
  const scope = await prisma.autoMemoryScope.create({ data: { id: 'inbox', ...times } });
  await check(true);
  const changed = await prisma.autoMemoryScope.update({ where: { id: scope.id }, data: { enabled: false, revision: 2 } });
  await check(false);
  expect(await prisma.autoMemoryScope.delete({ where: { id: scope.id } })).toEqual(changed);
  expect(await prisma.libraryFolder.delete({ where: { id: root.id } })).toEqual(root);
});
