import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';
import { grokSessionsDirectory } from './node-agent/harness-grok-library.js';
import { resolveGrokCli } from './node-agent/harness-grok.js';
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
    await rm(join(grokSessionsDirectory(), encodeURIComponent(cwd)), { recursive: true, force: true }).catch(() => undefined);
  }
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 60_000);

type Target = { harness: HarnessKind; name: string; env: (root: string) => Record<string, string> };

const targets: Target[] = [
  { harness: 'zcode', name: 'ZCode', env: (root) => ({
    ZCODE_SESSION_DB_PATH: join(root, 'native-sessions.db'),
    ZCODE_STORAGE_DIR: join(root, 'zcode-storage'),
  }) },
  { harness: 'grok', name: 'Grok', env: () => ({}) },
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
  const command = (body: Record<string, unknown>) => owner.post(`${base}/commands`).send(body);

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
    detail, snapshot, command, receipt, waitReceipt, waitTurn, restart, kill,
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

async function approvalProbe(target: Target) {
  const ctx = await openSession(target, 'approval');
  try {
    const first = await waitReady(ctx);
    expect(first).not.toBeNull();
    let ready = await waitReady(ctx);
    if (target.harness === 'zcode') {
      const guard = await ctx.command({ operation: 'configure', commandId: 'zcode-guarded', expectedEpoch: ready!.epoch,
        expectedSettingsRevision: ready!.view.settings?.revision ?? 0, changes: { permissionMode: 'guarded' } });
      if (guard.status === 200) {
        await ctx.waitReceipt('zcode-guarded');
        ready = await waitReady(ctx);
      }
    }
    const send = await ctx.command({ operation: 'send', commandId: `${target.harness}-approval`, expectedEpoch: ready!.epoch,
      text: target.harness === 'zcode'
        ? 'Run the shell command printf NATIVE_APPROVAL_OK and then reply with its output.'
        : 'Create a new file named native-approval.txt in the current project with the text NATIVE_APPROVAL_OK, then reply done.' });
    let approval;
    let current = ready!;
    if (send.status === 200) {
      for (let i = 0; i < 150; i += 1) {
        const row = await ctx.detail();
        if (row.snapshot) current = row.snapshot;
        approval = current.view.approvals[0];
        if (approval || ['completed', 'failed'].includes(current.view.turn?.status ?? '')) break;
        await sleep(200);
      }
    }
    let approvalOutcome = 'not_surfaced';
    if (approval) {
      const option = approval.options?.[0]?.id;
      const decision = option
        ? { operation: 'choosePermission', commandId: `${target.harness}-approval-choose`, expectedEpoch: current.epoch, requestId: approval.id, optionId: option }
        : { operation: 'resolveApproval', commandId: `${target.harness}-approval-choose`, expectedEpoch: current.epoch, requestId: approval.id, decision: 'accept' };
      const chosen = await ctx.command(decision);
      if (chosen.status === 200) {
        const ack = await ctx.waitReceipt(`${target.harness}-approval-choose`);
        if (ack.status === 'accepted') {
          approvalOutcome = 'approved';
          await ctx.waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 90_000);
        }
      }
    }
    const final = await ctx.detail();
    console.log(JSON.stringify({ event: 'real-vendor-probe', harness: target.harness, probe: 'approval',
      sendHttp: send.status, approval: approvalOutcome, approvalSurface: approval ? approval.kind : null,
      turn: final.snapshot?.view.turn?.status ?? null, threadId: final.snapshot?.threadId ?? final.threadId ?? null,
      sessionId: ctx.sessionId, stderrTail: await ctx.stderrTail(6) }));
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
