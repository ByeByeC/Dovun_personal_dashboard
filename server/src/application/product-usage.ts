/**
 * Owner-only product usage for this deployment.
 *
 * Raw events stay for `DOVUN_USAGE_RAW_DAYS` (default 90). Older rows roll into
 * daily counts of date, name, and surface, kept for `DOVUN_USAGE_DAILY_DAYS`
 * (default 400, never shorter than the raw window). Per-view detail exists only
 * while the raw row does. A timezone change does not rewrite a rolled-up day.
 * Daily deletion uses a UTC date cutoff, so the last kept day can be one
 * calendar day off. `DOVUN_USAGE_COLLECTION=0` validates and writes nothing, and
 * that request does not scan existing rows. The process that stores them still
 * applies this retention at most once per UTC day, including while collection is off.
 *
 * Live stats bucket remaining raw `occurredAt` instants with the stats query
 * timezone. That can disagree by a day with `localDay` stored at ingest.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../infrastructure/prisma.js';
import { DomainError } from '../domain/task.js';
import { calendarFormatter, localCalendarDate, scheduledInstant, shiftCalendarDate } from './reviews-clock.js';
import { runtimeEnv } from '../shared/runtime-env.js';
import { findSyncDevice } from './sync-log.js';
import { PRODUCT_USAGE_VIEWS } from './product-usage-views.js';

const RAW_DEFAULT = 90;
const DAILY_DEFAULT = 400;
const FUTURE_SLACK_MS = 10 * 60 * 1000;
const DAY_MS = 86_400_000;

const versionPattern = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const sessionEvent = z.object({
  eventId: z.string().uuid(),
  sessionId: z.string().uuid(),
  deviceId: z.string().uuid(),
  name: z.literal('session_started'),
  surface: z.enum(['mac_app', 'web']),
  bound: z.boolean(),
  appVersion: z.string().regex(versionPattern),
  occurredAt: z.string().datetime(),
}).strict();
const viewEvent = z.object({
  eventId: z.string().uuid(),
  sessionId: z.string().uuid(),
  deviceId: z.string().uuid(),
  name: z.literal('view_opened'),
  surface: z.enum(['mac_app', 'web']),
  view: z.enum(PRODUCT_USAGE_VIEWS),
  occurredAt: z.string().datetime(),
}).strict();

export const usageBatchSchema = z.object({
  tz: z.string().trim().min(1).max(80),
  events: z.array(z.discriminatedUnion('name', [sessionEvent, viewEvent])).max(20),
}).strict();

export type UsageBatch = z.infer<typeof usageBatchSchema>;
type UsageEvent = UsageBatch['events'][number];

export type UsageWindow = {
  from: string;
  to: string;
  tz: string;
  previous: { from: string; to: string };
  dates: string[];
  previousDates: string[];
  prevStart: Date;
  start: Date;
  end: Date;
  format: Intl.DateTimeFormat;
};

export type ProductUsageSection = {
  businessActiveDays: { value: number; previous: number };
  interfaceActiveDays: { value: number; previous: number };
  sessions: { value: number; previous: number };
  views: { value: number; previous: number };
  viewBreakdown: Array<{ view: string; count: number }>;
  detailRolledUp: boolean;
  retention: { rawDays: number; dailyDays: number };
};

function positiveInt(value: string | undefined, fallback: number) {
  if (!value || !/^\d{1,4}$/.test(value)) return fallback;
  const parsed = Number(value);
  return parsed >= 1 && parsed <= 3660 ? parsed : fallback;
}

export function usageRetention(env: NodeJS.ProcessEnv = process.env) {
  const rawDays = positiveInt(runtimeEnv('USAGE_RAW_DAYS', env), RAW_DEFAULT);
  const requested = positiveInt(runtimeEnv('USAGE_DAILY_DAYS', env), DAILY_DEFAULT);
  return { rawDays, dailyDays: Math.max(requested, rawDays) };
}

export function usageCollectionEnabled(env: NodeJS.ProcessEnv = process.env) {
  return runtimeEnv('USAGE_COLLECTION', env) !== '0';
}

/** Next UTC day that still needs a retention pass, or null when today already ran. */
export function usageMaintenanceDue(lastDay: string | null, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  return day === lastDay ? null : day;
}

function dedupeKey(event: UsageEvent) {
  return event.name === 'session_started' ? `session:${event.sessionId}` : `view:${event.sessionId}:${event.view}`;
}

function isUniqueConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function periodOf(day: string, range: UsageWindow): 'current' | 'previous' | null {
  if (day >= range.from && day <= range.to) return 'current';
  if (day >= range.previous.from && day <= range.previous.to) return 'previous';
  return null;
}

function bump(pair: { value: number; previous: number }, period: 'current' | 'previous' | null, amount = 1) {
  if (period === 'current') pair.value += amount;
  else if (period === 'previous') pair.previous += amount;
}

function dayStart(day: string, tz: string) {
  return scheduledInstant(day, '00:00', tz);
}

async function purgeProductUsage(now: Date, retention: { rawDays: number; dailyDays: number }) {
  const cutoff = new Date(now.getTime() - retention.rawDays * DAY_MS).toISOString();
  await prisma.$transaction(async (tx) => {
    const stale = await tx.productUsageEvent.findMany({
      where: { occurredAt: { lt: cutoff } },
      select: { id: true, localDay: true, name: true, surface: true },
    });
    const groups = new Map<string, { day: string; name: string; surface: string; count: number }>();
    for (const row of stale) {
      const removed = await tx.productUsageEvent.deleteMany({ where: { id: row.id, occurredAt: { lt: cutoff } } });
      if (removed.count !== 1) continue;
      const key = `${row.localDay}\0${row.name}\0${row.surface}`;
      const group = groups.get(key) ?? { day: row.localDay, name: row.name, surface: row.surface, count: 0 };
      group.count += 1;
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      await tx.productUsageDaily.upsert({
        where: { day_name_surface: { day: group.day, name: group.name, surface: group.surface } },
        create: { id: randomUUID(), ...group },
        update: { count: { increment: group.count } },
      });
    }
  });
  const dailyCutoff = shiftCalendarDate(now.toISOString().slice(0, 10), -retention.dailyDays);
  await prisma.productUsageDaily.deleteMany({ where: { day: { lt: dailyCutoff } } });
}

/** Roll and delete expired rows in this deployment's database. Collection being off does not skip it. */
export async function maintainProductUsage(now = new Date()) {
  await purgeProductUsage(now, usageRetention());
}

const USAGE_MAINTENANCE_MS = 60 * 60 * 1000;
let lastUsageMaintenanceDay: string | null = null;
let usageMaintenanceRunning = false;

/** Once per UTC day on the database this process owns. Not invoked from rejected ingest requests. */
export function startProductUsageMaintenance(now: () => Date = () => new Date()) {
  const tick = () => {
    if (usageMaintenanceRunning) return;
    const day = usageMaintenanceDue(lastUsageMaintenanceDay, now());
    if (!day) return;
    usageMaintenanceRunning = true;
    void maintainProductUsage(now())
      .then(() => { lastUsageMaintenanceDay = day; })
      .catch((error) => { console.error('使用记录保留期清理失败：', error); })
      .finally(() => { usageMaintenanceRunning = false; });
  };
  tick();
  const timer = setInterval(tick, USAGE_MAINTENANCE_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export async function recordProductUsage(body: unknown, options: { replica?: boolean; authorization?: string; now?: Date } = {}) {
  const batch = usageBatchSchema.parse(body);
  calendarFormatter(batch.tz);
  const now = options.now ?? new Date();
  const retention = usageRetention();
  if (!usageCollectionEnabled()) return { accepted: [] as Array<{ eventId: string; duplicate: boolean }>, disabled: true };
  let deviceOverride: string | null = null;
  if (options.replica) {
    const token = options.authorization?.startsWith('Bearer ') ? options.authorization.slice(7) : '';
    const device = token ? await findSyncDevice(token) : null;
    if (!device) throw new DomainError('AUTH_REQUIRED', '同步设备凭据无效', 401);
    deviceOverride = device.id;
  }
  const oldest = now.getTime() - retention.rawDays * DAY_MS;
  const newest = now.getTime() + FUTURE_SLACK_MS;
  const accepted: Array<{ eventId: string; duplicate: boolean }> = [];
  for (const event of batch.events) {
    const at = Date.parse(event.occurredAt);
    if (!Number.isFinite(at) || at < oldest || at > newest) {
      accepted.push({ eventId: event.eventId, duplicate: true });
      continue;
    }
    try {
      await prisma.productUsageEvent.create({
        data: {
          id: event.eventId,
          dedupeKey: dedupeKey(event),
          name: event.name,
          sessionId: event.sessionId,
          deviceId: deviceOverride ?? event.deviceId,
          surface: event.surface,
          bound: event.name === 'session_started' ? event.bound : null,
          appVersion: event.name === 'session_started' ? event.appVersion : null,
          view: event.name === 'view_opened' ? event.view : null,
          occurredAt: event.occurredAt,
          localDay: localCalendarDate(new Date(at), batch.tz),
          createdAt: now.toISOString(),
        },
      });
      accepted.push({ eventId: event.eventId, duplicate: false });
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      accepted.push({ eventId: event.eventId, duplicate: true });
    }
  }
  await purgeProductUsage(now, retention);
  return { accepted };
}

async function businessDays(range: UsageWindow) {
  const bounds = [...range.previousDates, ...range.dates];
  const active = new Set<string>();
  if (bounds.length === 0) return active;
  const rows = bounds.map((day) => Prisma.sql`(${day}, ${dayStart(day, range.tz).toISOString()}, ${dayStart(shiftCalendarDate(day, 1), range.tz).toISOString()})`);
  const found = await prisma.$queryRaw<Array<{ day: string }>>(Prisma.sql`
    WITH days(day, start_at, end_at) AS (VALUES ${Prisma.join(rows)})
    SELECT days.day AS day
    FROM days
    WHERE EXISTS (
      SELECT 1 FROM tasks
      WHERE deleted_at IS NULL AND created_at >= days.start_at AND created_at < days.end_at
    ) OR EXISTS (
      SELECT 1 FROM tasks
      WHERE deleted_at IS NULL AND status = 'done' AND completed_at >= days.start_at AND completed_at < days.end_at
    ) OR EXISTS (
      SELECT 1 FROM focus_sessions
      WHERE kind = 'focus' AND substr(started_at, 1, 10) = days.day
    ) OR EXISTS (
      SELECT 1 FROM agent_runs
      WHERE created_at >= days.start_at AND created_at < days.end_at
    )
  `);
  for (const row of found) active.add(String(row.day));
  return active;
}

function emptySection(retention: { rawDays: number; dailyDays: number }): ProductUsageSection {
  const zero = { value: 0, previous: 0 };
  return {
    businessActiveDays: { ...zero },
    interfaceActiveDays: { ...zero },
    sessions: { ...zero },
    views: { ...zero },
    viewBreakdown: [],
    detailRolledUp: false,
    retention,
  };
}

export async function loadProductUsage(range: UsageWindow): Promise<ProductUsageSection> {
  const retention = usageRetention();
  const section = emptySection(retention);
  const [active, raw, daily] = await Promise.all([
    businessDays(range),
    prisma.productUsageEvent.findMany({
      where: { occurredAt: { gte: range.prevStart.toISOString(), lt: range.end.toISOString() } },
      select: { name: true, view: true, occurredAt: true },
    }),
    prisma.productUsageDaily.findMany({
      where: { day: { gte: range.previous.from, lte: range.to } },
      select: { day: true, name: true, count: true },
    }),
  ]);
  for (const day of active) bump(section.businessActiveDays, periodOf(day, range));
  const interfaceDays = new Set<string>();
  const breakdown = new Map<string, number>();
  for (const event of raw) {
    const at = Date.parse(event.occurredAt);
    if (!Number.isFinite(at)) continue;
    const day = localCalendarDate(new Date(at), range.tz, range.format);
    const period = periodOf(day, range);
    if (event.name === 'session_started') {
      bump(section.sessions, period);
      if (period) interfaceDays.add(day);
    } else if (event.name === 'view_opened') {
      bump(section.views, period);
      if (period === 'current' && event.view) breakdown.set(event.view, (breakdown.get(event.view) ?? 0) + 1);
    }
  }
  for (const row of daily) {
    const period = periodOf(row.day, range);
    if (row.name === 'session_started') {
      bump(section.sessions, period, row.count);
      if (period && row.count > 0) interfaceDays.add(row.day);
    } else if (row.name === 'view_opened') {
      bump(section.views, period, row.count);
      if (period === 'current' && row.count > 0) section.detailRolledUp = true;
    }
  }
  for (const day of interfaceDays) bump(section.interfaceActiveDays, periodOf(day, range));
  section.viewBreakdown = [...breakdown.entries()]
    .map(([view, count]) => ({ view, count }))
    .sort((a, b) => b.count - a.count || a.view.localeCompare(b.view));
  return section;
}
