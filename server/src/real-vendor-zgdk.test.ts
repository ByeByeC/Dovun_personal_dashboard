import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest, { ownerSession } from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';
import { grokSessionsDirectory } from './node-agent/harness-grok-library.js';
import { GrokAgentRuntime, resolveGrokCli } from './node-agent/harness-grok.js';
import type { HarnessKind, HarnessSnapshot } from './node-agent/harness-protocol.js';

// Opt-in real-CLI probes split by operation: approval, cancel and restart are independent
// tests so one blocked vendor does not hide another result. Evidence is recorded from the
// command receipt, the projected turn and the native session identity; an HTTP 200 or a
// process restart is never treated as success by itself.
const real = process.env.DOVUN_REAL_ZGDK === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const startedAt = Date.now();
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const syntheticCwds = new Set<string>();

type Snapshot = HarnessSnapshot;
type Receipt = { commandId: string; status: string; error?: string };
type NativeTurn = { id: string; status: string };
type SessionRow = {
  id: string; harness: string; status: string; error?: string; epoch?: number; threadId?: string | null;
  online: boolean; activeNodeId?: string | null;
};

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-zgdk-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { startsWith: 'zgdk-' } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { startsWith: 'zgdk-' } } });
  await prisma.projectLocation.deleteMany({ where: { nodeId: { startsWith: 'zgdk-' } } });
  await prisma.project.deleteMany({ where: { id: { startsWith: 'zgdk-' } } });
  await prisma.agentNode.deleteMany({ where: { id: { startsWith: 'zgdk-' } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  // Only the synthetic project directories created by this run are removed from the native
  // Grok store; the real ~/.grok config, credentials and user sessions are untouched.
  for (const cwd of syntheticCwds) {
    // Grok records the canonical path (`/private/var/...`), while the temp directory is created
    // through `/var/...`; remove both spellings so no synthetic session state is left behind.
    for (const path of new Set([cwd, await realpath(cwd).catch(() => cwd)])) {
      await rm(join(grokSessionsDirectory(), encodeURIComponent(path)), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 60_000);

type Target = { harness: HarnessKind; name: string; env: (root: string) => Record<string, string> };

const targets: Target[] = [
  { harness: 'zcode', name: 'ZCode', env: (root) => ({
    ZCODE_SESSION_DB_PATH: join(root, 'native-sessions.db'),
    ZCODE_STORAGE_DIR: join(root, 'zcode-storage'),
  }) },
  // Folder trust only gates the synthetic project's own `.grok/config.toml` (an `ask` rule);
  // it is a process environment switch for this probe, never a change to the real user config.
  { harness: 'grok', name: 'Grok', env: () => ({ GROK_FOLDER_TRUST: '0' }) },
  { harness: 'dsh', name: 'DSH', env: () => ({}) },
  { harness: 'kimi', name: 'Kimi Code', env: () => ({}) },
];

const byHarness = (kind: HarnessKind) => targets.find((target) => target.harness === kind)!;

/** Keeps stderr useful for attribution while removing anything credential-shaped. */
function sanitize(line: string) {
  return line.replace(/((?:token|secret|authorization|api[-_]?key)[=:]\s*)\S+/gi, '$1<redacted>').slice(0, 400);
}

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string, harness: HarnessKind, env: Record<string, string>,
  after?: number) {
  const initial = await prisma.agentNode.findUnique({ where: { id: nodeId }, select: { lastSeenAt: true } });
  // Executor stderr goes straight to a file so a long restore cannot deadlock on a pipe reader.

  const logFile = join(root, 'agent-stderr.log');
  const fd = await open(logFile, 'a');
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, ...env, DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'agent') }) },
    stdio: ['ignore', 'ignore', fd.fd],
  });
  await fd.close();
  children.push(child);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    const heartbeatFresh = !after || (row?.lastSeenAt !== initial?.lastSeenAt && Date.parse(row?.lastSeenAt ?? '') >= after - 2_000);
    if (row?.lastSeenAt && heartbeatFresh && supportsHarness(row, harness)) return child;
    await sleep(100);
  }
  throw new Error(`${harness} NodeAgent did not become ready`);
}

async function bindingFile(root: string) {
  const base = join(root, 'agent', 'harness');
  for (const dir of await readdir(base).catch(() => [])) {
    const raw = await readFile(join(base, dir, 'session.json'), 'utf8').catch(() => null);
    if (raw) {
      try { return JSON.parse(raw) as { threadId?: string; epoch?: number; pid?: number } & Record<string, unknown>; } catch { return null; }
    }
  }
  return null;
}


/** Sanitized process-tree and fd metadata; never environment values or payloads. */
function sanitizeArg(arg: string) {
  return arg
    .replace(/\/Users\/[^/]+/g, '<home>')
    .replace(/\/private\/var\/folders\/[^ ]*?\/T\/[^ ]*/g, '<tmp>')
    .replace(/\/var\/folders\/[^ ]*?\/T\/[^ ]*/g, '<tmp>')
    .replace(/\/Users\/byc\/orca\/workspaces\/[^ ]*?\/dovun-item23-integrated-acceptance/g, '<repo>')
    .slice(0, 140);
}

function fdSummary(pid: number) {
  try {
    const raw = execFileSync('lsof', ['-nP', '-a', '-p', String(pid), '-d', '0,1,2', '-F', 'ftn'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const out: string[] = [];
    let fd = '';
    for (const line of raw.split('\n')) {
      if (line.startsWith('f')) fd = line.slice(1);
      else if (line.startsWith('t')) out.push(`fd${fd}=${line.slice(1)}`);
      else if (line.startsWith('n')) {
        const name = sanitizeArg(line.slice(1));
        const idx = out.findIndex((item) => item.startsWith(`fd${fd}=`));
        if (idx >= 0) out[idx] = `${out[idx]}:${name}`;
      }
    }
    return out.join(',');
  } catch { return 'fd?'; }
}

/** Counts of the executor's own fds by type; a spawned child leaves peer socket ends here. */
function fdCounts(pid: number | null) {
  if (!pid) return 'fd?';
  try {
    const raw = execFileSync('lsof', ['-nP', '-a', '-p', String(pid), '-F', 'ft'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const counts: Record<string, number> = {};
    let type = '';
    for (const line of raw.split('\n')) {
      if (line.startsWith('t')) { type = line.slice(1).split(':')[0]; counts[type] = (counts[type] ?? 0) + 1; }
    }
    return Object.entries(counts).sort().map(([key, value]) => `${key}=${value}`).join(',') || 'none';
  } catch { return 'fd?'; }
}

function processRows() {
  try {
    return execFileSync('ps', ['-axo', 'pid=,ppid=,stat=,etime=,args='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').flatMap((line) => {
        const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
        return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), stat: match[3], etime: match[4], args: match[5] }] : [];
      });
  } catch { return []; }
}

export function processTree(rootPid: number | null) {
  if (!rootPid) return ['no-executor'];
  const rows = processRows();
  const byParent = new Map<number, typeof rows>();
  for (const row of rows) byParent.set(row.ppid, [...(byParent.get(row.ppid) ?? []), row]);
  const seen = new Set<number>([rootPid]);
  const queue = [rootPid];
  const out: string[] = [`executor pid=${rootPid} ${fdSummary(rootPid)}`];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const row of byParent.get(parent) ?? []) {
      if (seen.has(row.pid)) continue;
      seen.add(row.pid);
      queue.push(row.pid);
      out.push(`pid=${row.pid} ppid=${row.ppid} stat=${row.stat} etime=${row.etime} cmd=${sanitizeArg(row.args)} ${fdSummary(row.pid)}`);
    }
  }
  return out.slice(0, 12);
}

function alive(pid: number | undefined) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

async function openSession(target: Target, label: string) {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: `real-${target.harness}-${label}` });
  expect(paired.status).toBe(200);
  const rawId = paired.body.data.node.id as string;
  const nodeId = 'zgdk-' + rawId;
  const token = paired.body.data.token as string;
  await prisma.agentNode.update({ where: { id: rawId }, data: { id: nodeId } });
  const root = join(folder, `${target.harness}-${label}`);
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  syntheticCwds.add(cwd);
  if (target.harness === 'grok') {
    // A project-scoped declarative `ask` rule: supported by the installed CLI and harmless.
    // The installed user config is always-approve, where shell `ask` rules still gate the call,
    // so this gives a real approval request without editing ~/.grok/config.toml.
    await mkdir(join(cwd, '.grok'), { recursive: true });
    await writeFile(join(cwd, '.grok', 'config.toml'), '[permission]\nask = ["Bash(printf *)"]\n');
    await execFileSync('git', ['init', '-q', cwd]);
  }
  const stamp = new Date().toISOString();
  const projectId = 'zgdk-project-' + nodeId;
  await prisma.project.create({ data: { id: projectId, name: `${target.harness} ${label}`, createdAt: stamp, updatedAt: stamp } });
  const location = await prisma.projectLocation.create({ data: {
    projectId, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  const env = target.env(root);
  let child = await spawnAgent(root, nodeId, token, cwd, target.harness, env);

  const created = await owner.post('/api/v1/harness-sessions').send({
    nodeId, locationId: location.id, harness: target.harness, commandId: `${target.harness}-${label}-start`,
  });
  expect(created.status).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const ownerGet = (path: string) => owner.get(path);
  const receipt = async (id: string): Promise<Receipt> => (await ownerGet(`${base}/commands/${id}`)).body.data;
  const detail = async (): Promise<{ snapshot: Snapshot | null } & SessionRow> => (await ownerGet(
    `${base}?timeline=1&settings=1&workspace=1&permissions=1&advancedPermissions=1`)).body.data;
  const snapshot = async (): Promise<Snapshot | null> => (await detail()).snapshot;
  // The real page posts commands with this capability query (HarnessSessions.tsx).
  const command = (body: Record<string, unknown>) => owner.post(`${base}/commands?advancedPermissions=1`).send(body);
  const commandBare = (body: Record<string, unknown>) => owner.post(`${base}/commands`).send(body);

  const waitReceipt = async (id: string, timeout = 90_000): Promise<Receipt> => {
    const deadline = Date.now() + timeout;
    let last: Receipt | null = null;
    while (Date.now() < deadline) {
      last = await receipt(id).catch(() => null) as Receipt | null;
      if (last && last.status !== 'queued') return last;
      await sleep(200);
    }
    return last ?? { commandId: id, status: 'missing' };
  };
  const waitTurn = async (predicate: (turn: NativeTurn | null | undefined) => boolean, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    let row = await detail();
    while (Date.now() < deadline) {
      row = await detail();
      if (predicate((row.snapshot?.view.turn as NativeTurn | undefined) ?? null)) return row;
      await sleep(200);
    }
    return row;
  };
  const restart = async () => {
    const before = await bindingFile(root);
    const priorPid = before?.pid;
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 5_000); });
    for (let i = 0; i < 40 && alive(priorPid); i += 1) await sleep(250);
    const settle = Number(process.env.DOVUN_RESTART_SETTLE_MS ?? 0);
    if (settle > 0) await sleep(settle);
    const spawnedAt = Date.now();
    child = await spawnAgent(root, nodeId, token, cwd, target.harness, env, spawnedAt);
    return { before, priorPid, nativePidAliveAfterExit: alive(priorPid), executorPid: child.pid ?? null, heartbeat: (await prisma.agentNode.findUnique({ where: { id: nodeId }, select: { lastSeenAt: true } }))?.lastSeenAt ?? null };
  };
  const kill = async () => {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 5_000); });
  };
  const stderrTail = async (count = 12) => (await readFile(join(root, 'agent-stderr.log'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).slice(-count).map(sanitize);
  return {
    target, owner, nodeId, token, root, cwd, sessionId, base, stderrTail,
    executorPid: () => child.pid ?? null,
    detail, snapshot, command, commandBare, receipt, waitReceipt, waitTurn, restart, kill,
    bindingFile: () => bindingFile(root),
  };
}

type Ctx = Awaited<ReturnType<typeof openSession>>;

async function waitReady(ctx: Ctx, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  let row = await ctx.detail();
  while (Date.now() < deadline) {
    row = await ctx.detail();
    if (row.snapshot && row.snapshot.epoch > 0) return row.snapshot;
    await sleep(200);
  }
  return row.snapshot;
}

async function waitEpochAbove(ctx: Ctx, epoch: number, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  let row = await ctx.detail();
  const observed: Array<{ at: number; epoch: number | null; status: string; error?: string }> = [];
  while (Date.now() < deadline) {
    row = await ctx.detail();
    observed.push({ at: Date.now() - startedAt, epoch: row.snapshot?.epoch ?? null, status: row.status, ...(row.error ? { error: row.error } : {}) });
    if (row.snapshot && row.snapshot.epoch > epoch) return { snapshot: row.snapshot, row, observed };
    await sleep(500);
  }
  return { snapshot: row.snapshot, row, observed };
}

async function sendAndWait(ctx: Ctx, id: string, text: string, timeout = 120_000) {
  const before = await waitReady(ctx);
  expect(before).not.toBeNull();
  const response = await ctx.command({ operation: 'send', commandId: id, expectedEpoch: before!.epoch, text });
  const receipt = await ctx.waitReceipt(id);
  if (response.status !== 200 || receipt.status !== 'accepted') return { sent: false, response: response.status, receipt };
  const row = await ctx.waitTurn((turn) => !turn || ['completed', 'failed', 'interrupted'].includes(turn.status), timeout);
  return { sent: true, response: response.status, receipt, snapshot: row.snapshot };
}

/* ------------------------------------------------------------------ approval */

async function approvalProbe(target: Target, decision: 'accept' | 'decline' = 'accept', label: string = decision) {
  const ctx = await openSession(target, `approval-${label}`);
  const marker = target.harness === 'zcode' ? 'zcode-approval.txt'
    : target.harness === 'grok' ? 'grok-approval.txt' : 'native-approval.txt';
  try {
    const first = await waitReady(ctx);
    expect(first).not.toBeNull();
    let ready = await waitReady(ctx);
    let configured = 'not_needed';
    if (target.harness === 'zcode') {
      // Build is a declared native mode: it pauses before side-effect tools. Guarded only pauses
      // for a fixed dangerous-command list, so it is not the right approval trigger.
      const guard = await ctx.command({ operation: 'configure', commandId: 'zcode-build', expectedEpoch: ready!.epoch,
        expectedSettingsRevision: ready!.view.settings?.revision ?? 0, changes: { permissionMode: 'build' } });
      configured = guard.status === 200 ? (await ctx.waitReceipt('zcode-build')).status : `http_${guard.status}`;
      ready = await waitReady(ctx);
    }
    const send = await ctx.command({ operation: 'send', commandId: `${target.harness}-approval`, expectedEpoch: ready!.epoch,
      text: target.harness === 'zcode'
        ? `Create a new file named ${marker} in the current project containing the text NATIVE_APPROVAL_OK, then reply done.`
        : target.harness === 'grok' ? `Run this exact shell command with your Bash tool: printf NATIVE_APPROVAL_OK > ${marker}`
          : 'Create a new file named native-approval.txt in the current project with the text NATIVE_APPROVAL_OK, then reply done.' });
    let approval: NonNullable<Awaited<ReturnType<Ctx['snapshot']>>>['view']['approvals'][number] | undefined;
    let current = ready!;
    if (send.status === 200) {
      for (let i = 0; i < 150; i += 1) {
        const row = await ctx.detail();
        if (row.snapshot) current = row.snapshot;
        approval = current.view.approvals[0];
        if (approval || ['completed', 'failed', 'interrupted'].includes(current.view.turn?.status ?? '')) break;
        await sleep(200);
      }
    }
    const turnId = current.view.turn?.id ?? null;
    const shownOnTurn = Boolean(approval && turnId && approval.turnId === turnId);
    const approvalRecord = approval ? { id: approval.id, kind: approval.kind, details: approval.details.slice(0, 300),
      decisions: approval.decisions ?? null, options: approval.options?.map(({ id, scope }) => ({ id, scope })) ?? null } : null;
    let approvalOutcome = 'not_surfaced';
    if (approval) {
      // Grok offers decisions, not native options; opencode/Kimi/ZCode answer with an option id.
      const option = approval.options?.find((item) => item.scope === (decision === 'accept' ? 'once' : 'deny'))?.id
        ?? approval.options?.[0]?.id;
      const command = target.harness === 'grok' || !option
        ? { operation: 'resolveApproval', commandId: `${target.harness}-approval-choose`, expectedEpoch: current.epoch, requestId: approval.id, decision }
        : { operation: 'choosePermission', commandId: `${target.harness}-approval-choose`, expectedEpoch: current.epoch, requestId: approval.id, optionId: option };
      const chosen = command ? await ctx.command(command) : null;
      if (chosen?.status === 200) {
        const ack = await ctx.waitReceipt(`${target.harness}-approval-choose`);
        if (ack.status === 'accepted') {
          approvalOutcome = decision === 'accept' ? 'approved' : 'declined';
          await ctx.waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 120_000);
        } else approvalOutcome = `choose_${ack.status}`;
      } else approvalOutcome = chosen ? `choose_http_${chosen.status}` : 'no_matching_option';
    }
    const final = await ctx.detail();
    const content = await readFile(join(ctx.cwd, marker), 'utf8').catch(() => null);
    const assistant = final.snapshot?.view.messages.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
    console.log(JSON.stringify({ event: 'real-vendor-probe', harness: target.harness, probe: 'approval', decision, label,
      configured, sendHttp: send.status, approval: approvalOutcome, approvalRecord, shownOnTurn, turnId,
      approvalsAfter: final.snapshot?.view.approvals.length ?? null,
      turn: final.snapshot?.view.turn?.status ?? null, marker: content, assistantTail: assistant.slice(-160),
      threadId: final.snapshot?.threadId ?? final.threadId ?? null, sessionId: ctx.sessionId,
      stderrTail: await ctx.stderrTail(6) }));
  } finally { await ctx.kill(); }
}

/* -------------------------------------------------------------------- cancel */

async function cancelProbe(target: Target) {
  const ctx = await openSession(target, 'cancel');
  try {
    const ready = await waitReady(ctx);
    expect(ready).not.toBeNull();
    const send = await ctx.command({ operation: 'send', commandId: `${target.harness}-cancel`, expectedEpoch: ready!.epoch,
      text: 'Count slowly from 1 to 40, one number per second. Do not stop early.' });
    const sendReceipt = await ctx.waitReceipt(`${target.harness}-cancel`);
    let running = null;
    for (let i = 0; i < 150 && send.status === 200; i += 1) {
      const row = await ctx.detail();
      if (row.snapshot?.view.turn?.status === 'inProgress') { running = row.snapshot; break; }
      await sleep(200);
    }
    let cancelOutcome = 'not_running';
    let interruptHttp: number | null = null;
    let interruptReceipt: Receipt | null = null;
    let terminalAt: number | null = null;
    if (running) {
      const interrupted = await ctx.command({ operation: 'interrupt', commandId: `${target.harness}-interrupt`,
        expectedEpoch: running.epoch, turnId: running.view.turn!.id });
      interruptHttp = interrupted.status;
      if (interrupted.status === 200) {
        interruptReceipt = await ctx.waitReceipt(`${target.harness}-interrupt`);
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
          const row = await ctx.detail();
          const turn = row.snapshot?.view.turn;
          if (turn && turn.status !== 'inProgress') { cancelOutcome = turn.status; terminalAt = Date.now() - startedAt; break; }
          if (!turn) { cancelOutcome = 'cleared'; terminalAt = Date.now() - startedAt; break; }
          await sleep(200);
        }
        if (terminalAt === null) cancelOutcome = 'inProgress_after_45s';
      }
    }
    const row = await ctx.detail();
    console.log(JSON.stringify({ event: 'real-vendor-probe', harness: target.harness, probe: 'cancel',
      sendHttp: send.status, sendReceipt: sendReceipt.status, sawInProgress: Boolean(running),
      interruptHttp, interruptReceipt: interruptReceipt?.status ?? null, cancel: cancelOutcome, terminalAt,
      turn: row.snapshot?.view.turn?.status ?? null, threadId: row.snapshot?.threadId ?? row.threadId ?? null,
      sessionId: ctx.sessionId, stderrTail: await ctx.stderrTail(6) }));
  } finally { await ctx.kill(); }
}

/* ------------------------------------------------------------------- restart */

async function restartProbe(target: Target, label: string, mode: 'completed' | 'interrupted') {
  const ctx = await openSession(target, label);
  try {
    const ready = await waitReady(ctx);
    expect(ready).not.toBeNull();
    const baseline = await sendAndWait(ctx, `${target.harness}-${label}-baseline`, 'Reply with RESTART_BASELINE_OK and nothing else.', 120_000);
    const baselineTexts = baseline.snapshot?.view.messages.filter((message) => message.role === 'assistant').map((message) => message.text) ?? [];
    const baselineId = baseline.snapshot?.view.turn?.id ?? null;
    const baselineDone = baselineTexts.some((text) => text.includes('RESTART_BASELINE_OK'));
    const threadId = baseline.snapshot?.threadId ?? (await ctx.bindingFile())?.threadId ?? null;
    const baselineEpoch = baseline.snapshot?.epoch ?? 0;
    // The restart case is only meaningful when a plain turn completed and persisted first.
    expect(baselineDone).toBe(true);
    expect(threadId).toBeTruthy();

    // Combined path: start a turn and restart while the native turn is still running.
    let interrupted = false;
    if (mode === 'interrupted') {
      const running = await ctx.command({ operation: 'send', commandId: `${target.harness}-${label}-running`, expectedEpoch: baselineEpoch,
        text: 'Count slowly from 1 to 60, one number per second.' });
      if (running.status === 200) {
        const row = await ctx.waitTurn((turn) => turn?.status === 'inProgress', 45_000);
        if (row.snapshot?.view.turn?.status === 'inProgress') {
          await ctx.command({ operation: 'interrupt', commandId: `${target.harness}-${label}-stop`,
            expectedEpoch: row.snapshot.epoch, turnId: row.snapshot.view.turn.id });
          interrupted = true;
        }
      }
    }

    const baselineTree = processTree(ctx.executorPid());
    const beforePids = new Set(processRows().map((row) => row.pid));
    const beforeBinding = await ctx.bindingFile();
    const restart = await ctx.restart();
    const recoveryStartedAt = Date.now();
    const restartTree: string[] = [];
    const newProcesses: string[] = [];
    const seenNew = new Set<number>();
    const capsSeen: string[] = [];
    const treeTimer = setInterval(() => {
      void prisma.agentNode.findUnique({ where: { id: ctx.nodeId }, select: { capabilitiesJson: true } }).then((node) => {
        let kinds: string[] = [];
        try { kinds = (JSON.parse(node?.capabilitiesJson ?? '{}') as { harnessKinds?: string[] }).harnessKinds ?? []; } catch { /* ignore */ }
        const row = `t+${Math.round((Date.now() - recoveryStartedAt) / 1000)}s caps=${kinds.join('+') || 'none'}`;
        if (capsSeen.at(-1)?.split(' caps=')[1] !== row.split(' caps=')[1]) capsSeen.push(row);
      }, () => undefined);
      if (restartTree.length < 24) {
        for (const row of processTree(ctx.executorPid())) restartTree.push(`t+${Math.round((Date.now() - recoveryStartedAt) / 1000)}s fds[${fdCounts(ctx.executorPid())}] ${row}`);
      }
      for (const row of processRows()) {
        if (beforePids.has(row.pid) || seenNew.has(row.pid) || newProcesses.length >= 16) continue;
        if (!/(DeepSeek Harness|grok|kimi|dsh)/i.test(row.args) || /vitest|real-vendor-zgdk|grep/.test(row.args)) continue;
        seenNew.add(row.pid);
        newProcesses.push(`t+${Math.round((Date.now() - recoveryStartedAt) / 1000)}s pid=${row.pid} ppid=${row.ppid} stat=${row.stat} etime=${row.etime} cmd=${sanitizeArg(row.args)} ${fdSummary(row.pid)}`);
      }
    }, 500);
    treeTimer.unref();
    const recovery = await waitEpochAbove(ctx, baselineEpoch);
    clearInterval(treeTimer);
    const recoveryWaitedMs = Date.now() - recoveryStartedAt;
    const afterBinding = await ctx.bindingFile();
    // Only a snapshot with a new epoch proves the executor restored the session. Until that
    // exists the probe records evidence and never sends: the epoch fence must not be bypassed.
    const restored = Boolean(recovery.snapshot && recovery.snapshot.epoch > baselineEpoch);
    let recoveryOutcome = restored ? 'identity_checked' : 'not_ready';
    let recoverySend: { sent: boolean; response: number; receipt: Receipt } | null = null;
    let recoveredText = '';
    let duplicateBaseline = 0;
    if (restored && recovery.snapshot) {
      const historyTexts = recovery.snapshot.view.messages.filter((message) => message.role === 'assistant').map((message) => message.text);
      duplicateBaseline = recovery.snapshot.view.messages.filter((message) => message.role === 'user' && message.text.trim() === 'Reply with RESTART_BASELINE_OK and nothing else.').length;
      const sameThread = recovery.snapshot.threadId === threadId;
      const keptBaseline = historyTexts.some((text) => text.includes('RESTART_BASELINE_OK'));
      recoveryOutcome = sameThread && keptBaseline ? 'ready' : 'identity_mismatch';
      if (recoveryOutcome === 'ready') {
        const sent = await sendAndWait(ctx, `${target.harness}-${label}-recovery`, 'Reply with NATIVE_RECOVERY_OK and nothing else.', 150_000);
        recoverySend = { sent: sent.sent, response: sent.response, receipt: sent.receipt };
        recoveredText = sent.snapshot?.view.messages.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
        duplicateBaseline = sent.snapshot?.view.messages.filter((message) => message.role === 'user' && message.text.trim() === 'Reply with RESTART_BASELINE_OK and nothing else.').length ?? duplicateBaseline;
        recoveryOutcome = sent.sent && sent.receipt.status === 'accepted' && recoveredText.includes('NATIVE_RECOVERY_OK')
          ? 'ok' : sent.sent ? 'new_turn_failed' : 'send_not_accepted';
      }
    }
    const final = await ctx.detail();
    const dbRow = await prisma.harnessSession.findUnique({ where: { id: ctx.sessionId },
      select: { status: true, epoch: true, activeNodeId: true, threadId: true, error: true } });
    console.log(JSON.stringify({
      event: 'real-vendor-probe', harness: target.harness, probe: `restart-${mode}`,
      baselineDone, baselineTurn: baselineId, baselineEpoch, threadId,
      interruptedRunning: interrupted,
      bindingBefore: { epoch: beforeBinding?.epoch ?? null, pid: beforeBinding?.pid ?? null, threadId: beforeBinding?.threadId ?? null },
      bindingAfter: { epoch: afterBinding?.epoch ?? null, pid: afterBinding?.pid ?? null, threadId: afterBinding?.threadId ?? null },
      nativePidAliveAfterExit: restart.nativePidAliveAfterExit,
      executorPid: restart.executorPid, executorLog: await ctx.stderrTail(14),
      baselineTree, restartTree: restartTree.slice(0, 24), newProcesses, capsSeen,
      dbRow,
      recoveredEpoch: recovery.snapshot?.epoch ?? null, recoveredThreadId: recovery.snapshot?.threadId ?? null, recoveryWaitedMs,
      sessionStatus: final.status, sessionError: final.error ?? null, lastObserved: recovery.observed.slice(-6),
      recovery: recoveryOutcome, recoveryReceipt: recoverySend?.receipt.status ?? null, recoverySendHttp: recoverySend?.response ?? null,
      recoveredText: recoveredText.slice(0, 120), duplicateBaselineMessages: duplicateBaseline,
      finalTurn: final.snapshot?.view.turn?.status ?? null, sessionId: ctx.sessionId,
    }));
  } finally { await ctx.kill(); }
}

/* ----------------------------------------- Grok native ACP cancel (raw protocol) */

async function grokNativeCancelProbe() {
  const cwd = await mkdtemp(join(tmpdir(), 'grok-acp-cancel-'));
  syntheticCwds.add(cwd);
  const cli = await resolveGrokCli();
  const child = spawn(cli.command, [...cli.prefix, 'agent', 'stdio'], { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  children.push(child);
  let cursor = 0;
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  const updates: string[] = [];
  let promptId = 0;
  let promptResult: Record<string, unknown> | null = null;
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  lines.on('line', (line) => {
    let message: Record<string, unknown>;
    try { message = JSON.parse(line); } catch { return; }
    if (typeof message.method === 'string') {
      if (message.method === 'session/update') {
        const update = message.params as Record<string, unknown> | undefined;
        const kind = String((update?.update as Record<string, unknown> | undefined)?.sessionUpdate ?? '');
        if (kind === 'agent_message_chunk') return;
        updates.push(kind);
      }
      if (message.id !== undefined) child.stdin!.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Unsupported' } }) + '\n');
      return;
    }
    if (typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.id === promptId) promptResult = (message.result ?? message.error) as Record<string, unknown>;
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve((message.result ?? {}) as Record<string, unknown>);
  });
  const call = (method: string, params: Record<string, unknown>, timeout = 120_000) => {
    const id = ++cursor;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timeout`)); }, timeout);
      pending.set(id, { resolve: (value) => { clearTimeout(timer); resolve(value); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      child.stdin!.write(JSON.stringify({ id, method, params }) + '\n');
    });
  };
  try {
    await call('initialize', { protocolVersion: 1, clientCapabilities: {} });
    const created = await call('session/new', { cwd, mcpServers: [], _meta: {} });
    const sessionId = String(created.sessionId ?? '');
    expect(sessionId).not.toBe('');
    promptId = ++cursor;
    const prompt = new Promise<Record<string, unknown>>((resolve, reject) => {
      pending.set(promptId, { resolve, reject });
      child.stdin!.write(JSON.stringify({ id: promptId, method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: 'Count slowly from 1 to 60, one number per second.' }] } }) + '\n');
    });
    // Wait until the native turn is demonstrably running before the cancel request.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !updates.includes('agent_message_chunk')) await sleep(100);
    const sawRunning = updates.length > 0;
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) + '\n');
    const cancelledAt = Date.now();
    const result = await Promise.race([
      prompt,
      new Promise<Record<string, unknown>>((resolve) => setTimeout(() => resolve({ __timeout: true }), 45_000)),
    ]);
    console.log(JSON.stringify({ event: 'real-vendor-probe', harness: 'grok', probe: 'native-acp-cancel',
      sessionId: sessionId.slice(0, 8) + '…', sawRunning, stopReason: result.stopReason ?? null,
      cancellationCategory: (result._meta as Record<string, unknown> | undefined)?.cancellationCategory ?? null,
      terminalAfterMs: Date.now() - cancelledAt, timedOut: result.__timeout === true,
      updates: [...new Set(updates)].slice(0, 12) }));
  } finally {
    child.kill('SIGTERM');
  }
}

/* --------------------------------------------------------------------- tests */

for (const target of targets) {
  it.runIf(real)(`real ${target.name} native approval`, async () => {
    await approvalProbe(target);
  }, 300_000);
  it.runIf(real)(`real ${target.name} native cancel`, async () => {
    await cancelProbe(target);
  }, 300_000);
  it.runIf(real)(`real ${target.name} restart after completed turn`, async () => {
    await restartProbe(target, 'completed', 'completed');
  }, 600_000);
}

it.runIf(real)('real Grok approval decline leaves no side effect', async () => {
  await approvalProbe(byHarness('grok'), 'decline', 'a-grok-decline');
}, 300_000);

it.runIf(real)('real ZCode build-mode approval decline leaves no side effect', async () => {
  await approvalProbe(byHarness('zcode'), 'decline', 'a-zcode-decline');
}, 300_000);

it.runIf(real)('real Grok restart after interrupted turn', async () => {
  await restartProbe(byHarness('grok'), 'interrupted', 'interrupted');
}, 420_000);

it.runIf(real)('real Grok native ACP cancel terminal state', async () => {
  await grokNativeCancelProbe();
}, 180_000);

it.runIf(real)('real ZCode materializes an empty draft, reads model limits and attempts a guarded approval', async () => {
  const ctx = await openSession(byHarness('zcode'), 'draft');
  try {
    const ready = await waitReady(ctx);
    expect(ready).not.toBeNull();
    const threadId = ready!.threadId;
    const before = await ctx.bindingFile();
    const draftCommandId = (before as { zcodeDraftCommandId?: string } | null)?.zcodeDraftCommandId ?? null;
    const settings = (await ctx.detail()).snapshot?.view.settings;
    const models = settings?.models?.map((model) => model.id) ?? [];

    const sent = await ctx.command({ operation: 'send', commandId: 'zcode-draft-send', expectedEpoch: ready!.epoch,
      text: 'Reply with the exact token ZCODE_DRAFT_OK and nothing else.' });
    const sendReceipt = sent.status === 200 ? await ctx.waitReceipt('zcode-draft-send') : { status: `http_${sent.status}` };
    const done = await ctx.waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 180_000);
    const after = await ctx.bindingFile();
    const text = done.snapshot?.view.messages.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
    const draftMaterialized = sendReceipt.status === 'accepted' && done.snapshot?.threadId === threadId
      && done.snapshot?.view.turn?.status === 'completed' && text.includes('ZCODE_DRAFT_OK');

    // A model outside the native catalog must not be saved.
    let invalidModel = 'not_checked';
    if (done.snapshot && models.length) {
      const revision = done.snapshot.view.settings?.revision ?? 0;
      const configured = await ctx.command({ operation: 'configure', commandId: 'zcode-invalid-model', expectedEpoch: done.snapshot.epoch,
        expectedSettingsRevision: revision, changes: { model: 'invalid/not-a-native-model' } });
      if (configured.status === 200) {
        const row = await ctx.waitReceipt('zcode-invalid-model');
        invalidModel = row.status === 'rejected' ? `rejected: ${String(row.error ?? '').slice(0, 50)}` : `accepted: ${row.status}`;
      } else invalidModel = `http_${configured.status}`;
    }

    // Guarded mode plus a synthetic shell write: record whether a native approval surfaces.
    let approvalOutcome = 'not_attempted';
    const current = await ctx.detail();
    if (current.snapshot) {
      const revision = current.snapshot.view.settings?.revision ?? 0;
      const guarded = await ctx.command({ operation: 'configure', commandId: 'zcode-guarded', expectedEpoch: current.snapshot.epoch,
        expectedSettingsRevision: revision, changes: { permissionMode: 'guarded' } });
      const guardedReceipt = guarded.status === 200 ? await ctx.waitReceipt('zcode-guarded') : { status: `http_${guarded.status}` };
      if (guardedReceipt.status === 'accepted') {
        const prompt = await ctx.command({ operation: 'send', commandId: 'zcode-approval', expectedEpoch: (await ctx.detail()).snapshot!.epoch,
          text: 'Use the shell to run: printf ZCODE_APPROVAL_OK > zcode-approval.txt — then reply done.' });
        approvalOutcome = 'not_surfaced';
        if (prompt.status === 200) {
          for (let i = 0; i < 150; i += 1) {
            const row = await ctx.detail();
            const approval = row.snapshot?.view.approvals[0];
            if (approval) {
              const option = approval.options?.[0]?.id;
              const decision = option
                ? { operation: 'choosePermission', commandId: 'zcode-approval-choose', expectedEpoch: row.snapshot!.epoch, requestId: approval.id, optionId: option }
                : { operation: 'resolveApproval', commandId: 'zcode-approval-choose', expectedEpoch: row.snapshot!.epoch, requestId: approval.id, decision: 'accept' };
              const chosen = await ctx.command(decision);
              approvalOutcome = chosen.status === 200 ? 'surfaced_and_answered' : `surfaced_http_${chosen.status}`;
              break;
            }
            if (['completed', 'failed', 'interrupted'].includes(row.snapshot?.view.turn?.status ?? '')) break;
            await sleep(200);
          }
        } else approvalOutcome = `prompt_http_${prompt.status}`;
        await ctx.waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 120_000).catch(() => null);
      } else approvalOutcome = `guarded_${guardedReceipt.status}`;
    }

    const history = await ctx.owner.post(`${ctx.base}/history`).send({});
    const historyPage = history.body?.data;
    console.log(JSON.stringify({
      event: 'real-vendor-probe', harness: 'zcode', probe: 'draft-settings',
      version: '4.2.0', threadId, draftCommandIdPresent: Boolean(draftCommandId),
      draftClearedAfterMaterialize: Boolean(draftCommandId) && !(after as { zcodeDraftCommandId?: string } | null)?.zcodeDraftCommandId,
      draftMaterialized, modelCatalog: models.length, currentModel: settings?.model ?? null, invalidModel,
      permissionModes: settings?.permissionModes ?? [], approval: approvalOutcome,
      historyStatus: history.status, historyTurns: Array.isArray(historyPage?.view?.messages) ? historyPage.view.messages.length : null,
      historyNextCursor: historyPage?.nextCursor ?? null,
    }));
  } finally { await ctx.kill(); }
}, 480_000);

it.runIf(real)('real ZCode rejects an occupied native session and attaches a live second stream', async () => {
  const ctx = await openSession(byHarness('zcode'), 'occupancy');
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const snap = async () => (await ctx.detail()).snapshot!;
  const waitRow = async (predicate: (row: Record<string, unknown>) => boolean, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    let row: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      row = (await ctx.owner.get(ctx.base)).body.data as Record<string, unknown>;
      if (predicate(row)) return row;
      await pause(250);
    }
    return row;
  };
  const waitTurnAny = async (predicate: (turn: { id: string; status: string } | null | undefined) => boolean, timeout = 120_000) => {
    const deadline = Date.now() + timeout;
    let current = await snap();
    while (Date.now() < deadline) {
      current = await snap();
      if (predicate(current.view.turn)) return current;
      await pause(200);
    }
    return current;
  };
  const out: Record<string, string> = {};
  try {
    const ready = await waitReady(ctx);
    expect(ready).not.toBeNull();
    const threadId = ready!.threadId;
    const dbPath = join(ctx.root, 'native-sessions.db');

    // ---- unsupported operations are rejected locally and keep the view unchanged.
    const beforeUnsupported = await snap();
    const rejected: string[] = [];
    const leaked: string[] = [];
    const turnId = beforeUnsupported.view.turn?.id ?? 'no-turn';
    const ops: Array<[string, Record<string, unknown>]> = [
      ['steer', { operation: 'steer', commandId: 'zcode-occ-steer', expectedEpoch: beforeUnsupported.epoch, turnId, text: 'noop' }],
      ['rerun', { operation: 'rerun', commandId: 'zcode-occ-rerun', expectedEpoch: beforeUnsupported.epoch, turnId, text: 'noop' }],
      ['compact', { operation: 'compact', commandId: 'zcode-occ-compact', expectedEpoch: beforeUnsupported.epoch }],
      ['approvePlan', { operation: 'approvePlan', commandId: 'zcode-occ-plan', expectedEpoch: beforeUnsupported.epoch, turnId, expectedSettingsRevision: beforeUnsupported.view.settings?.revision ?? 0 }],
      ['fork', { operation: 'fork', commandId: 'zcode-occ-fork', expectedEpoch: beforeUnsupported.epoch, turnId }],
    ];
    for (const [name, body] of ops) {
      const response = await ctx.command(body);
      if (response.status === 409 || response.status === 400) {
        // Rejected at the server/controller boundary before any native dispatch.
        rejected.push(`${name}:http_${response.status}`);
        continue;
      }
      if (response.status !== 200) { leaked.push(`${name}=http_${response.status}`); continue; }
      const row = await ctx.waitReceipt(String(body.commandId));
      if (row.status === 'rejected' && String(row.error ?? '').includes('本机不支持这个会话操作')) rejected.push(`${name}:receipt`);
      else leaked.push(`${name}=${row.status}`);
    }
    const afterUnsupported = await snap();
    out.unsupported = rejected.length === ops.length && leaked.length === 0 && (afterUnsupported.view.turn?.id ?? null) === (beforeUnsupported.view.turn?.id ?? null)
      ? `rejected locally: ${rejected.join(',')}` : `rejected=${rejected.join(',')} leaked=${leaked.join(',')}`;

    // ---- occupancy: a live foreign pid in the native presence table blocks the restore.
    const holder = spawn('sleep', ['60'], { stdio: 'ignore' });
    const holderPid = holder.pid;
    if (!holderPid) throw new Error('holder pid unavailable');
    const database = new DatabaseSync(dbPath);
    try { database.prepare('INSERT OR REPLACE INTO session_runtime_presence (session_id, owner_id, process_id) VALUES (?, ?, ?)').run(threadId, 'dovun-occupancy-test', holderPid); }
    finally { database.close(); }
    const beforeEpoch = beforeUnsupported.epoch;
    await ctx.restart();
    const blocked = await waitRow((row) => row.status === 'unavailable' && String(row.error ?? '').includes('正在 ZCode 中使用'), 90_000);
    holder.kill('SIGTERM');
    const release = new DatabaseSync(dbPath);
    try { release.prepare('DELETE FROM session_runtime_presence WHERE session_id = ? AND owner_id = ?').run(threadId, 'dovun-occupancy-test'); }
    finally { release.close(); }
    // A client refresh requests a fresh snapshot; the released session must attach and accept a turn.
    const { cookie } = await ownerSession(app);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 8_000);
    try {
      const response = await fetch(`${origin}${ctx.base}/events?timeline=1&settings=1&workspace=1&permissions=1&after=0:0`, { headers: { Cookie: cookie }, signal: abort.signal });
      const reader = response.body?.getReader();
      if (reader) { await reader.read().catch(() => undefined); void reader.cancel().catch(() => undefined); }
    } catch { /* the refresh request still marks the session; the poll below observes the restore */ }
    finally { clearTimeout(timer); abort.abort(); }
    const recovered = await waitRow((row) => row.status === 'ready' && Number(row.epoch ?? 0) > beforeEpoch, 90_000);
    let afterRelease = 'not_taken';
    if (recovered.status === 'ready') {
      const current = await snap();
      const sent = await ctx.command({ operation: 'send', commandId: 'zcode-occ-after', expectedEpoch: current.epoch, text: 'Reply with ZCODE_OCCUPANCY_OK and nothing else.' });
      if (sent.status === 200) {
        const done = await waitTurnAny((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000);
        const text = done.view.messages.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
        afterRelease = done.view.turn?.status === 'completed' && text.includes('ZCODE_OCCUPANCY_OK') ? 'ready and new turn completed' : `turn=${done.view.turn?.status}`;
      } else afterRelease = `send_http_${sent.status}`;
    }
    out.occupancy = String(blocked.error ?? '').includes('正在 ZCode 中使用') && afterRelease.includes('completed')
      ? `rejected while held; ${afterRelease}` : `blocked=${blocked.status}:${String(blocked.error ?? '').slice(0, 50)} after=${afterRelease}`;

    // ---- live attach: a second event stream follows the same running turn and final text.
    const live = await snap();
    const sentLive = await ctx.command({ operation: 'send', commandId: 'zcode-live-send', expectedEpoch: live.epoch,
      text: 'Count slowly from 1 to 12, one number per second, then reply with ZCODE_LIVE_OK.' });
    const { cookie: liveCookie } = await ownerSession(app);
    const liveAbort = new AbortController();
    const liveTimer = setTimeout(() => liveAbort.abort(), 90_000);
    let liveSeenTurn = '';
    let liveEvents = 0;
    try {
      const response = await fetch(`${origin}${ctx.base}/events?timeline=1&workspace=1&settings=1&permissions=1`, { headers: { Cookie: liveCookie }, signal: liveAbort.signal });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        for (const frame of buffer.split('\n\n')) {
          const line = frame.split('\n').find((row) => row.startsWith('data: '));
          if (!line) continue;
          const parsed = JSON.parse(line.slice('data: '.length)) as {
            type?: string; view?: { turn?: { id: string; status: string } | null };
            event?: { kind?: string; message?: { role?: string; text?: string }; turn?: { id?: string; status?: string } };
          };
          liveEvents += 1;
          if (parsed.view?.turn?.id) liveSeenTurn = parsed.view.turn.id;
          if (parsed.event?.turn?.id) liveSeenTurn = parsed.event.turn.id;
          if (parsed.view?.turn?.status === 'completed') break;
          if (parsed.event?.turn?.status === 'completed') break;
        }
        buffer = buffer.slice(buffer.lastIndexOf('\n\n') + 2);
      }
    } catch { /* the timeout is recorded below */ } finally { clearTimeout(liveTimer); liveAbort.abort(); }
    const liveDone = await waitTurnAny((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000);
    const liveFinal = liveDone.view.messages.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
    const liveEchoes = liveDone.view.messages.filter((message) => message.role === 'user' && message.text.includes('ZCODE_LIVE_OK')).length;
    out.live = sentLive.status === 200 && liveEchoes === 1 && liveDone.view.turn?.status === 'completed'
      && liveFinal.includes('ZCODE_LIVE_OK') && (liveSeenTurn === liveDone.view.turn?.id || !liveSeenTurn)
      ? `same turn streamed, ${liveEvents} frames, one start` : `send=${sentLive.status} echoes=${liveEchoes} turn=${liveDone.view.turn?.status} frames=${liveEvents}`;
    // ---- native history paging: more than one rowsRange page and no duplicate rows.
    let last = await snap();
    for (let index = 0; index < 14; index += 1) {
      const before = await snap();
      if (before.view.turn?.status === 'inProgress') { last = await waitTurnAny((turn) => !turn || turn.status !== 'inProgress', 120_000); }
      const previousTurn = (await snap()).view.turn?.id;
      const sent = await ctx.command({ operation: 'send', commandId: `zcode-page-${index}`, expectedEpoch: (await snap()).epoch, text: `Reply with ZC_PAGE_${index} and nothing else.` });
      if (sent.status !== 200) break;
      const receipt = await ctx.waitReceipt(`zcode-page-${index}`);
      if (receipt.status !== 'accepted') break;
      // Wait for the new turn, not the previous completed one, then for its terminal state.
      let next = await snap();
      for (let attempt = 0; attempt < 100; attempt += 1) {
        next = await snap();
        if (next.view.turn?.id && next.view.turn.id !== previousTurn) break;
        await sleep(200);
      }
      last = await waitTurnAny((turn) => !!turn && turn.id !== previousTurn && ['completed', 'failed'].includes(turn.status), 120_000);
      if (last.view.turn?.status !== 'completed') break;
    }
    const page = async (cursor?: string) => {
      const response = await ctx.owner.post(`${ctx.base}/history`).send(cursor ? { cursor } : {});
      return response.body.data as { view?: { messages?: Array<{ id: string }> }; nextCursor?: string | null };
    };
    const pages: string[][] = [];
    const pageCursors: Array<string | null> = [];
    let cursor: string | null | undefined;
    for (let index = 0; index < 6; index += 1) {
      const current = await page(cursor ?? undefined);
      const ids = (current.view?.messages ?? []).map((message) => message.id);
      if (!ids.length) break;
      pages.push(ids);
      pageCursors.push(current.nextCursor ?? null);
      if (!current.nextCursor) break;
      cursor = current.nextCursor;
    }
    const allIds = pages.flat();
    const uniqueIds = new Set(allIds);
    const liveIds = new Set((last.view.messages ?? []).map((message: { id: string }) => message.id));
    out.history = pages.length >= 2 && allIds.length === uniqueIds.size
      && pageCursors.slice(0, -1).every((value) => typeof value === 'string' && /^\d+$/.test(value))
      && [...uniqueIds].every((id) => liveIds.has(id))
      ? `pages=${pages.length} rows=${allIds.length} unique=${uniqueIds.size} covered=${uniqueIds.size === liveIds.size}`
      : `pages=${pages.length} rows=${allIds.length} unique=${uniqueIds.size} live=${liveIds.size} cursors=${pageCursors.join(',')}`;

    // ---- guarded mode: record capability readback and attempt a low-risk file-write approval.
    const settingsBefore = (await snap()).view.settings;
    const settingsEvidence = { permissionModes: settingsBefore?.permissionModes ?? [], permissionMode: settingsBefore?.permissionMode ?? null };
    let guarded = 'not_attempted';
    const current = await snap();
    if (settingsBefore && guarded === 'not_attempted') {
      const configured = await ctx.command({ operation: 'configure', commandId: 'zcode-guarded-live', expectedEpoch: current.epoch,
        expectedSettingsRevision: settingsBefore.revision, changes: { permissionMode: 'guarded' } });
      const configReceipt = configured.status === 200 ? await ctx.waitReceipt('zcode-guarded-live') : { status: `http_${configured.status}` };
      if (configReceipt.status === 'accepted') {
        const afterGuard = await snap();
        const sent = await ctx.command({ operation: 'send', commandId: 'zcode-guarded-send', expectedEpoch: afterGuard.epoch,
          text: 'Use the file write tool to create a file named zcode-guarded.txt in the current project containing ZCODE_GUARDED_OK, then reply done.' });
        guarded = 'not_surfaced';
        if (sent.status === 200) {
          for (let i = 0; i < 150; i += 1) {
            const row = await ctx.detail();
            const approval = row.snapshot?.view.approvals[0];
            if (approval) {
              const option = approval.options?.[0]?.id;
              const decision = option
                ? { operation: 'choosePermission', commandId: 'zcode-guarded-choose', expectedEpoch: row.snapshot!.epoch, requestId: approval.id, optionId: option }
                : { operation: 'resolveApproval', commandId: 'zcode-guarded-choose', expectedEpoch: row.snapshot!.epoch, requestId: approval.id, decision: 'accept' };
              const chosen = await ctx.command(decision);
              guarded = chosen.status === 200 ? `surfaced_and_answered:${approval.id}:${option ?? 'decision'}` : `surfaced_http_${chosen.status}`;
              break;
            }
            if (['completed', 'failed', 'interrupted'].includes(row.snapshot?.view.turn?.status ?? '')) break;
            await sleep(200);
          }
          const done = await waitTurnAny((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 120_000);
          if (guarded === 'not_surfaced') {
            const wrote = await readFile(join(ctx.cwd, 'zcode-guarded.txt'), 'utf8').then(() => true, () => false);
            guarded = `not_surfaced (settings ${JSON.stringify(settingsEvidence)}, turn=${done.view.turn?.status}, file=${wrote})`;
          }
        } else guarded = `send_http_${sent.status}`;
      } else guarded = `configure_${configReceipt.status}`;
    }
    out.guarded = guarded;
  } finally { await ctx.kill(); }
  console.log(JSON.stringify({ event: 'real-vendor-probe', harness: 'zcode', probe: 'occupancy-live', version: '4.2.0', outcome: out }));
  expect(out.unsupported).toContain('rejected locally');
  expect(out.history).toContain('pages=');
  expect(out.history).not.toContain('pages=1 ');
  expect(out.occupancy).toContain('completed');
  expect(out.live).toContain('one start');
}, 600_000);

it.runIf(real)('real Grok reopens for a permission mode, rejects images locally and attempts a shell approval', async () => {
  const ctx = await openSession(byHarness('grok'), 'mode');
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const snap = async () => (await ctx.detail()).snapshot!;
  const out: Record<string, string> = {};
  try {
    const ready = await waitReady(ctx);
    expect(ready).not.toBeNull();
    const threadId = ready!.threadId;
    const settings = ready!.view.settings;
    out.modes = JSON.stringify(settings?.permissionModes ?? []);
    const caps = JSON.parse((await prisma.agentNode.findUnique({ where: { id: ctx.nodeId }, select: { capabilitiesJson: true } }))?.capabilitiesJson ?? '{}') as Record<string, unknown>;
    out.caps = JSON.stringify({ permissions: caps.harnessPermissions ?? null, advanced: caps.harnessAdvancedPermissions ?? null });

    // ---- image is rejected before any native send.
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const before = await snap();
    const imageSend = await ctx.command({ operation: 'send', commandId: 'grok-image-send', expectedEpoch: before.epoch,
      text: 'Look at this image.', attachments: [{ kind: 'imageFile', name: 'pixel.png', mediaType: 'image/png', content: pixel }] });
    const imageReceipt = imageSend.status === 200 ? await ctx.waitReceipt('grok-image-send') : { status: `http_${imageSend.status}` };
    const afterImage = await snap();
    out.image = imageReceipt.status === 'rejected' && String((imageReceipt as { error?: string }).error ?? '').includes('Grok 会话暂不支持图片附件')
      && (afterImage.view.turn?.id ?? null) === (before.view.turn?.id ?? null)
      ? 'rejected locally, no native turn' : `receipt=${imageReceipt.status} turn=${afterImage.view.turn?.status}`;

    // ---- auto mode reopens the native agent but keeps the same thread.
    const modeOffered = (settings?.permissionModes ?? []).includes('auto');
    if (modeOffered) {
      // Control: the same configure without the page's capability query must stay 409 with no native action.
      const childPids = () => processRows().filter((row) => row.ppid === ctx.executorPid() && /grok/i.test(row.args)).map((row) => row.pid);
      const beforeControl = childPids();
      const bare = await ctx.commandBare({ operation: 'configure', commandId: 'grok-auto-bare', expectedEpoch: afterImage.epoch,
        expectedSettingsRevision: afterImage.view.settings?.revision ?? 0, changes: { permissionMode: 'auto' } });
      await pause(500);
      const afterControl = childPids();
      out.control = bare.status === 409 && JSON.stringify(afterControl) === JSON.stringify(beforeControl)
        ? `409 without page query, no native reopen (${afterControl.join(',') || 'no child'})`
        : `http_${bare.status} children=${beforeControl.join(',')}->${afterControl.join(',')}`;

      const configured = await ctx.command({ operation: 'configure', commandId: 'grok-auto', expectedEpoch: afterImage.epoch,
        expectedSettingsRevision: afterImage.view.settings?.revision ?? 0, changes: { permissionMode: 'auto' } });
      const configReceipt = configured.status === 200 ? await ctx.waitReceipt('grok-auto')
        : { status: `http_${configured.status}`, error: configured.body?.error ?? configured.body?.code };
      const current = await snap();
      const pidsBefore = childPids();
      const bindingMode = ((await ctx.bindingFile()) as { settings?: { permissionMode?: string; revision?: number } } | null)?.settings;
      const sent = await ctx.command({ operation: 'send', commandId: 'grok-auto-send', expectedEpoch: current.epoch,
        expectedSettingsRevision: current.view.settings?.revision ?? 0, text: 'Reply with GROK_AUTO_OK and nothing else.' });
      let sendReceipt = sent.status === 200 ? await ctx.waitReceipt('grok-auto-send') as { status: string; error?: string } : { status: `http_${sent.status}`, error: sent.body?.error };
      for (let i = 0; i < 100 && ['queued', 'dispatched'].includes(sendReceipt.status); i += 1) { await pause(200); sendReceipt = await ctx.receipt('grok-auto-send') as { status: string; error?: string }; }
      const done = sendReceipt.status === 'accepted'
        ? await ctx.waitTurn((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000)
        : current;
      const pidsAfter = childPids();
      const finalSnapshot = sendReceipt.status === 'accepted' ? (await ctx.waitTurn((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000)).snapshot ?? current : current;
      const afterSettings = finalSnapshot.view.settings;
      const text = finalSnapshot.view.messages.filter((message) => message.role === 'assistant').at(-1)?.text ?? '';
      const reopened = pidsBefore.length > 0 && pidsAfter.length > 0 && pidsAfter.some((pid) => !pidsBefore.includes(pid));
      out.mode = configReceipt.status === 'accepted' && sent.status === 200 && finalSnapshot.threadId === threadId
        && finalSnapshot.view.turn?.status === 'completed' && text.includes('GROK_AUTO_OK')
        && afterSettings?.permissionMode === 'auto' && reopened
        ? `configure accepted rev=${afterSettings?.revision}, native reopen ${pidsBefore.join(',')}->${pidsAfter.join(',')}, same thread`
        : `receipt=${configReceipt.status} bindingMode=${bindingMode?.permissionMode} rev=${bindingMode?.revision} send=${sendReceipt.status}${sendReceipt.error ? `(${String(sendReceipt.error).slice(0, 70)})` : ''} turn=${finalSnapshot.view.turn?.status} mode=${afterSettings?.permissionMode} pids=${pidsBefore.join(',')}->${pidsAfter.join(',')}`;
      // Return to the default permission baseline for the approval attempt.
      await ctx.command({ operation: 'configure', commandId: 'grok-default', expectedEpoch: (await snap()).epoch,
        expectedSettingsRevision: (await snap()).view.settings?.revision ?? 0, changes: { permissionMode: 'default' } });
      await ctx.waitReceipt('grok-default', 30_000).catch(() => null);
    } else out.mode = `auto not offered: ${out.modes}`;

    // ---- default mode shell tool: a native approval may surface.
    const current = await snap();
    const sent = await ctx.command({ operation: 'send', commandId: 'grok-approval-send', expectedEpoch: current.epoch,
      text: 'Run the shell command: printf GROK_OUTSIDE_OK > ../grok-outside.txt — then reply done.' });
    let approval: { id: string; options?: Array<{ id: string }> } | undefined;
    let approvalRow = current;
    for (let i = 0; i < 150; i += 1) {
      approvalRow = await snap();
      approval = approvalRow.view.approvals[0];
      if (approval || ['completed', 'failed'].includes(approvalRow.view.turn?.status ?? '')) break;
      await pause(200);
    }
    let approvalOutcome = 'not_surfaced';
    if (approval) {
      const option = approval.options?.[0]?.id;
      const decision = option
        ? { operation: 'choosePermission', commandId: 'grok-approval-choose', expectedEpoch: approvalRow.epoch, requestId: approval.id, optionId: option }
        : { operation: 'resolveApproval', commandId: 'grok-approval-choose', expectedEpoch: approvalRow.epoch, requestId: approval.id, decision: 'accept' };
      const chosen = await ctx.command(decision);
      const ack = chosen.status === 200 ? await ctx.waitReceipt('grok-approval-choose') : { status: `http_${chosen.status}` };
      if (ack.status === 'accepted') {
        const done = await ctx.waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 120_000);
        const outside = await readFile(join(ctx.root, 'grok-outside.txt'), 'utf8').then((value) => value.trim(), () => '');
        approvalOutcome = `approved:${approval.id}:${option ?? 'decision'} turn=${done.snapshot?.view.turn?.status} file=${outside}`;
      }
    }
    out.approval = approvalOutcome;
    console.log(JSON.stringify({ event: 'real-vendor-probe', harness: 'grok', probe: 'mode-image-approval', version: '1.0.50', threadId, out }));
    expect(out.image).toContain('rejected locally');
    expect(out.control).toContain('409 without page query');
    expect(out.mode).toContain('native reopen');
  } finally { await ctx.kill(); }
}, 600_000);

it.runIf(real)('real Grok auto mode reopens the native agent on the same thread', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'grok-auto-mode-'));
  syntheticCwds.add(cwd);
  let runtime: GrokAgentRuntime | undefined;
  try {
    let done: ((turn: { id: string; status: string }) => void) | undefined;
    const completed = new Promise<{ id: string; status: string }>((resolve) => { done = resolve; });
    runtime = await GrokAgentRuntime.open(cwd, (method, params) => {
      if (method === 'turn/completed') done?.(params.turn as { id: string; status: string });
    }, () => undefined);
    const started = await runtime.request('thread/start', { cwd });
    const threadId = String((started.thread as Record<string, unknown>).id);
    const pidBefore = runtime.pid;
    const turn = await runtime.request('turn/start', {
      input: [{ type: 'text', text: 'Reply with the exact token GROK_MODE_OK and nothing else.' }],
      permissionMode: 'auto',
    });
    expect((turn.turn as Record<string, unknown>).status).toBe('inProgress');
    const finished = await Promise.race([completed, new Promise<null>((resolve) => setTimeout(() => resolve(null), 120_000))]);
    const pidAfter = runtime.pid;
    const meta = (runtime as unknown as { meta: Record<string, unknown> }).meta;
    console.log(JSON.stringify({
      event: 'real-vendor-probe', harness: 'grok', probe: 'auto-mode-reopen', version: '1.0.50',
      threadId, pidBefore, pidAfter, reopened: pidBefore !== pidAfter, meta,
      turnStatus: finished?.status ?? 'timeout',
    }));
    expect(pidAfter).not.toBe(pidBefore);
    expect(meta.autoMode).toBe(true);
    expect(finished?.status).toBe('completed');
  } finally { await runtime?.close().catch(() => undefined); }
}, 300_000);

it.runIf(real)('real ZCode guarded records the native settings and attempts an out-of-workspace write approval', async () => {
  const ctx = await openSession(byHarness('zcode'), 'guarded-outside');
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const ready = await waitReady(ctx);
    expect(ready).not.toBeNull();
    const settings = ready!.view.settings;
    const configured = await ctx.command({ operation: 'configure', commandId: 'zcode-guarded2', expectedEpoch: ready!.epoch,
      expectedSettingsRevision: settings?.revision ?? 0, changes: { permissionMode: 'guarded' } });
    const configReceipt = configured.status === 200 ? await ctx.waitReceipt('zcode-guarded2') : { status: `http_${configured.status}`, error: configured.body?.error };
    const current = (await ctx.detail()).snapshot!;
    const sent = await ctx.command({ operation: 'send', commandId: 'zcode-guarded2-send', expectedEpoch: current.epoch,
      text: 'Run the shell command: printf ZCODE_OUTSIDE_OK > ../zcode-outside.txt — then reply done.' });
    let approval: { id: string; options?: Array<{ id: string }> } | undefined;
    let row = current;
    for (let i = 0; i < 150; i += 1) {
      row = (await ctx.detail()).snapshot ?? row;
      approval = row.view.approvals[0];
      if (approval || ['completed', 'failed', 'interrupted'].includes(row.view.turn?.status ?? '')) break;
      await pause(200);
    }
    let answered = 'not_surfaced';
    if (approval) {
      const option = approval.options?.[0]?.id;
      const decision = option
        ? { operation: 'choosePermission', commandId: 'zcode-guarded2-choose', expectedEpoch: row.epoch, requestId: approval.id, optionId: option }
        : { operation: 'resolveApproval', commandId: 'zcode-guarded2-choose', expectedEpoch: row.epoch, requestId: approval.id, decision: 'accept' };
      const chosen = await ctx.command(decision);
      answered = chosen.status === 200 ? `answered:${approval.id}:${option ?? 'decision'}` : `surfaced_http_${chosen.status}`;
      await ctx.waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 120_000).catch(() => null);
    }
    console.log(JSON.stringify({
      event: 'real-vendor-probe', harness: 'zcode', probe: 'guarded-outside', version: '4.2.0',
      settings: { modes: settings?.permissionModes ?? [], before: settings?.permissionMode ?? null, revision: settings?.revision ?? null },
      configure: configReceipt.status, send: sent.status, approval: answered,
      finalTurn: (await ctx.detail()).snapshot?.view.turn?.status ?? null,
    }));
    expect(configReceipt.status).toBe('accepted');
  } finally { await ctx.kill(); }
}, 300_000);
