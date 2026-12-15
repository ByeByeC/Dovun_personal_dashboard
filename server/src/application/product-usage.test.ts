import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from '../app.js';
import { prisma } from '../infrastructure/prisma.js';
import { ownerSession } from '../test-auth.js';
import { localCalendarDate, shiftCalendarDate } from './reviews-clock.js';
import { statsOverview } from './stats-overview.js';
import { maintainProductUsage, usageMaintenanceDue, usageRetention } from './product-usage.js';
import { relayPathAllowed, usageIngestSkipsTaskSync } from './workspace-relay.js';

const TZ = 'Asia/Shanghai';
const SECRET = 'usage-secret-title-不应出现';
const CHAT = 'usage-secret-chat-不应出现';
const envs = ['DOVUN_SYNC_URL', 'DOVUN_SYNC_TOKEN', 'DOVUN_SERVER_MODE', 'DOVUN_USAGE_COLLECTION', 'DOVUN_USAGE_RAW_DAYS', 'DOVUN_USAGE_DAILY_DAYS', 'CLIENT_ORIGIN'] as const;
const saved = new Map<string, string | undefined>(envs.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function setEnv(values: Partial<Record<(typeof envs)[number], string>>) {
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
}

function ids() {
  return { eventId: randomUUID(), sessionId: randomUUID(), deviceId: randomUUID() };
}

function sessionEvent(at = new Date().toISOString(), surface: 'web' | 'mac_app' = 'web') {
  return { ...ids(), name: 'session_started' as const, surface, bound: false, appVersion: '0.6.21', occurredAt: at };
}

function viewEvent(sessionId: string, view: string, at = new Date().toISOString()) {
  return { eventId: randomUUID(), sessionId, deviceId: randomUUID(), name: 'view_opened' as const, surface: 'web' as const, view, occurredAt: at };
}

async function post(events: unknown[], tz = TZ) {
  const session = await ownerSession(app);
  return supertest(app).post('/api/usage/events').set('Cookie', session.cookie).set('X-CSRF-Token', session.csrf).send({ tz, events });
}

async function usage(from: string, to: string) {
  const overview = await statsOverview({ from, to, tz: TZ });
  if ('error' in overview.usage) throw new Error(overview.usage.error.message);
  return overview.usage;
}

function listen(status = 200) {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { accepted: [] }, error: null }));
  });
  return new Promise<{ url: string; hits: string[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, hits, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

describe('product usage', () => {
  beforeEach(async () => {
    await prisma.productUsageEvent.deleteMany();
    await prisma.productUsageDaily.deleteMany();
  });

  it('keeps the adjustable retention defaults and refuses task-sync coupling', () => {
    expect(usageRetention({})).toEqual({ rawDays: 90, dailyDays: 400 });
    expect(usageRetention({ DOVUN_USAGE_RAW_DAYS: '30', DOVUN_USAGE_DAILY_DAYS: '10' })).toEqual({ rawDays: 30, dailyDays: 30 });
    expect(usageRetention({ DOVUN_USAGE_RAW_DAYS: 'nope' })).toEqual({ rawDays: 90, dailyDays: 400 });
    expect(usageIngestSkipsTaskSync('POST', '/api/usage/events')).toBe(true);
    expect(usageIngestSkipsTaskSync('GET', '/api/usage/events')).toBe(false);
    expect(relayPathAllowed('/api/usage/events', 'POST')).toBe(true);
  });

  it('separates business-active days from interface activity and stores no personal text', async () => {
    const today = localCalendarDate(new Date(), TZ);
    const quiet = await usage(today, today);
    expect(quiet.businessActiveDays).toEqual({ value: 0, previous: 0 });
    expect(quiet.interfaceActiveDays).toEqual({ value: 0, previous: 0 });
    expect(JSON.stringify(quiet)).not.toContain('deviceId');

    const created = new Date().toISOString();
    await prisma.task.create({ data: { title: SECRET, createdAt: created, updatedAt: created } });
    const deletedAt = shiftCalendarDate(today, -1);
    await prisma.task.create({ data: { title: SECRET, status: 'done', deletedAt: `${deletedAt}T00:00:00.000Z`, completedAt: `${deletedAt}T01:00:00.000Z`, createdAt: `${deletedAt}T00:00:00.000Z`, updatedAt: created } });
    await prisma.focusSession.create({ data: { kind: 'focus', startedAt: `${shiftCalendarDate(today, -2)}T09:00`, endedAt: `${shiftCalendarDate(today, -2)}T09:25`, durationMinutes: 25, createdAt: created } });
    const conversation = await prisma.conversation.create({ data: { createdAt: created, updatedAt: created } });
    const message = await prisma.message.create({ data: { conversationId: conversation.id, role: 'user', content: CHAT, status: 'completed', createdAt: created } });
    const runDay = shiftCalendarDate(today, -3);
    await prisma.agentRun.create({ data: { conversationId: conversation.id, sourceUserMessageId: message.id, requestKey: randomUUID(), requestHash: 'h', contextJson: '{}', modelMessagesJson: '[]', cursorJson: '{}', createdAt: `${runDay}T03:00:00.000Z`, updatedAt: created } });

    const started = sessionEvent();
    const opened = viewEvent(started.sessionId, 'today');
    const saved = await post([started, opened]);
    expect(saved.status).toBe(200);
    expect(saved.body.data.accepted).toEqual([{ eventId: started.eventId, duplicate: false }, { eventId: opened.eventId, duplicate: false }]);
    const rows = await prisma.productUsageEvent.findMany();
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(rows)).not.toContain(CHAT);

    const window = await usage(shiftCalendarDate(today, -3), today);
    expect(window.businessActiveDays.value).toBe(3);
    expect(window.interfaceActiveDays.value).toBe(1);
    expect(window.sessions.value).toBe(1);
    expect(window.views.value).toBe(1);
    expect(window.viewBreakdown).toEqual([{ view: 'today', count: 1 }]);
    expect(JSON.stringify(window)).not.toContain(SECRET);
  });

  it('counts one session and one page open, and drops stale or future events without failing the batch', async () => {
    const first = sessionEvent();
    const replay = await post([first]);
    const again = await post([{ ...first }]);
    const otherId = await post([{ ...first, eventId: randomUUID() }]);
    expect(replay.body.data.accepted[0].duplicate).toBe(false);
    expect(again.body.data.accepted[0].duplicate).toBe(true);
    expect(otherId.body.data.accepted[0].duplicate).toBe(true);
    expect(await prisma.productUsageEvent.count({ where: { name: 'session_started' } })).toBe(1);

    const page = viewEvent(first.sessionId, 'stats');
    const repeated = await post([page, { ...page, eventId: randomUUID() }]);
    expect(repeated.body.data.accepted.map((item: { duplicate: boolean }) => item.duplicate)).toEqual([false, true]);
    expect(await prisma.productUsageEvent.count({ where: { name: 'view_opened' } })).toBe(1);

    const fresh = sessionEvent();
    const stale = sessionEvent(new Date(Date.now() - 200 * 86_400_000).toISOString());
    const soon = sessionEvent(new Date(Date.now() + 5 * 60_000).toISOString());
    const later = sessionEvent(new Date(Date.now() + 30 * 60_000).toISOString());
    const mixed = await post([stale, soon, later, fresh]);
    expect(mixed.status).toBe(200);
    expect(mixed.body.data.accepted).toEqual([
      { eventId: stale.eventId, duplicate: true },
      { eventId: soon.eventId, duplicate: false },
      { eventId: later.eventId, duplicate: true },
      { eventId: fresh.eventId, duplicate: false },
    ]);
    const storedSoon = await prisma.productUsageEvent.findUnique({ where: { id: soon.eventId } });
    expect(storedSoon?.occurredAt).toBe(soon.occurredAt);
    expect(await prisma.productUsageEvent.findUnique({ where: { id: stale.eventId } })).toBeNull();
  });

  it('rejects unknown pages and extra fields, and only the owner can read or write', async () => {
    const before = await prisma.productUsageEvent.count();
    const unknown = await post([viewEvent(randomUUID(), 'board')]);
    const extra = await post([{ ...sessionEvent(), title: SECRET }]);
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('VALIDATION_ERROR');
    expect(extra.status).toBe(400);
    expect(await prisma.productUsageEvent.count()).toBe(before);
    expect((await supertest(app).post('/api/usage/events').send({ tz: TZ, events: [] })).status).toBe(401);
    expect((await supertest(app).get('/api/stats/overview').query({ from: '2026-12-01', to: '2026-12-01', tz: TZ })).status).toBe(401);

    const session = await ownerSession(app);
    const connection = await supertest(app).post('/api/v1/connections').set('Cookie', session.cookie).set('X-CSRF-Token', session.csrf).send({ name: 'usage-external', host: 'codex', topicIds: [], includeInbox: false, autoActions: [] });
    expect(connection.status).toBe(200);
    try {
      const denied = await supertest(app).post('/api/usage/events').set('Authorization', `Bearer ${connection.body.data.token}`).send({ tz: TZ, events: [sessionEvent()] });
      expect(denied.status).toBe(403);
      expect(await prisma.productUsageEvent.count()).toBe(before);
    } finally {
      await prisma.connection.deleteMany({ where: { id: connection.body.data.id } });
    }
  });

  it('rolls raw rows into daily counts and stops writing when collection is off', async () => {
    const oldDay = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10);
    const ancient = shiftCalendarDate(new Date().toISOString().slice(0, 10), -500);
    await prisma.productUsageEvent.create({ data: { id: randomUUID(), dedupeKey: `view:${randomUUID()}:today`, name: 'view_opened', sessionId: randomUUID(), deviceId: randomUUID(), surface: 'web', view: 'today', occurredAt: `${oldDay}T00:00:00.000Z`, localDay: oldDay, createdAt: `${oldDay}T00:00:00.000Z` } });
    await prisma.productUsageDaily.create({ data: { id: randomUUID(), day: ancient, name: 'session_started', surface: 'web', count: 4 } });
    setEnv({ DOVUN_USAGE_RAW_DAYS: '30', DOVUN_USAGE_DAILY_DAYS: '400' });
    expect((await post([sessionEvent()])).status).toBe(200);
    expect(await prisma.productUsageEvent.count({ where: { localDay: oldDay } })).toBe(0);
    expect(await prisma.productUsageDaily.findFirst({ where: { day: oldDay, name: 'view_opened' } })).toMatchObject({ count: 1 });
    expect(await prisma.productUsageDaily.findFirst({ where: { day: ancient } })).toBeNull();
    const rolled = await usage(oldDay, oldDay);
    expect(rolled.views).toEqual({ value: 1, previous: 0 });
    expect(rolled.viewBreakdown).toEqual([]);
    expect(rolled.detailRolledUp).toBe(true);
    expect(rolled.retention).toEqual({ rawDays: 30, dailyDays: 400 });

    const kept = await prisma.productUsageEvent.count();
    setEnv({ DOVUN_USAGE_COLLECTION: '0' });
    const disabled = await post([sessionEvent()]);
    expect(disabled.body.data.disabled).toBe(true);
    expect(await prisma.productUsageEvent.count()).toBe(kept);
  });

  it('leaves expired rows in place on a disabled ingest and removes them on the daily maintenance pass', async () => {
    const oldDay = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10);
    const ancient = shiftCalendarDate(new Date().toISOString().slice(0, 10), -500);
    await prisma.productUsageEvent.create({ data: { id: randomUUID(), dedupeKey: `view:${randomUUID()}:today`, name: 'view_opened', sessionId: randomUUID(), deviceId: randomUUID(), surface: 'web', view: 'today', occurredAt: `${oldDay}T00:00:00.000Z`, localDay: oldDay, createdAt: `${oldDay}T00:00:00.000Z` } });
    await prisma.productUsageDaily.create({ data: { id: randomUUID(), day: ancient, name: 'session_started', surface: 'web', count: 4 } });
    setEnv({ DOVUN_USAGE_COLLECTION: '0', DOVUN_USAGE_RAW_DAYS: '30', DOVUN_USAGE_DAILY_DAYS: '400' });
    const disabled = await post([sessionEvent()]);
    expect(disabled.status).toBe(200);
    expect(disabled.body.data).toMatchObject({ disabled: true, accepted: [] });
    expect(await prisma.productUsageEvent.count({ where: { localDay: oldDay } })).toBe(1);
    expect(await prisma.productUsageDaily.count({ where: { day: ancient } })).toBe(1);
    expect(usageMaintenanceDue('2026-12-16', new Date('2026-12-16T23:00:00.000Z'))).toBeNull();
    expect(usageMaintenanceDue('2026-12-16', new Date('2026-12-17T00:00:00.000Z'))).toBe('2026-12-17');
    expect(usageMaintenanceDue(null, new Date('2026-12-16T00:00:00.000Z'))).toBe('2026-12-16');

    await maintainProductUsage(new Date());
    expect(await prisma.productUsageEvent.count()).toBe(0);
    expect(await prisma.productUsageDaily.findFirst({ where: { day: oldDay, name: 'view_opened', surface: 'web' } })).toMatchObject({ count: 1 });
    expect(await prisma.productUsageDaily.findFirst({ where: { day: ancient } })).toBeNull();
  });

  it('relays a bound Mac, writes on the hub, and replaces the replica device id', async () => {
    const hub = await listen();
    const outbox = await prisma.syncOutbox.count();
    try {
      setEnv({ DOVUN_SYNC_URL: hub.url, DOVUN_SYNC_TOKEN: 'relay-token-0123456789abcdef' });
      const forwarded = await post([sessionEvent()]);
      expect(forwarded.status).toBe(200);
      expect(hub.hits).toEqual(['/api/v1/sync/relay/api/usage/events']);
      expect(await prisma.productUsageEvent.count()).toBe(0);
      expect(await prisma.syncOutbox.count()).toBe(outbox);

      await hub.close();
      const down = await post([sessionEvent()]);
      expect(down.status).toBe(502);
      expect(await prisma.productUsageEvent.count()).toBe(0);

      setEnv({ DOVUN_SYNC_URL: hub.url, DOVUN_SYNC_TOKEN: 'relay-token-0123456789abcdef', DOVUN_SERVER_MODE: '1', CLIENT_ORIGIN: 'http://127.0.0.1,http://localhost' });
      const direct = await post([sessionEvent(new Date().toISOString(), 'web')]);
      expect(direct.status).toBe(200);
      expect(direct.body.data.accepted[0].duplicate).toBe(false);
      expect(await prisma.productUsageEvent.count()).toBe(1);
    } finally {
      await hub.close();
    }

    for (const key of envs) {
      if (saved.get(key) === undefined) delete process.env[key];
      else process.env[key] = saved.get(key);
    }
    const session = await ownerSession(app);
    const paired = await supertest(app).post('/api/v1/sync/devices').set('Cookie', session.cookie).set('X-CSRF-Token', session.csrf).send({ name: 'usage-mac' });
    expect(paired.status).toBe(200);
    const clientDevice = randomUUID();
    const event = { ...sessionEvent(), deviceId: clientDevice };
    const relayed = await supertest(app).post('/api/v1/sync/relay/api/usage/events').set('Authorization', `Bearer ${paired.body.data.token}`).send({ tz: TZ, events: [event] });
    expect(relayed.status).toBe(200);
    expect((await prisma.productUsageEvent.findUnique({ where: { id: event.eventId } }))?.deviceId).toBe(paired.body.data.deviceId);
    expect(clientDevice).not.toBe(paired.body.data.deviceId);
  });
});
