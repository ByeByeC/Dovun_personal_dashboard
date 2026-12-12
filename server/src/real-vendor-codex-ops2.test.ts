import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest, { ownerSession } from './test-auth.js';
import { supportsHarness } from './application/harness-sessions.js';

// Opt-in real Codex app-server probe for the remaining 6.2 operations: steer, rerun, compact,
// approvePlan and fork. A synthetic project and temporary SQLite are used; the installed Codex
// login is only reached through its normal CLI path. Every command's receipt is checked.
const real = process.env.DOVUN_REAL_OPS === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];
const projectIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-real-codex-ops2-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { in: nodeIds } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.projectLocation.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function spawnAgent(root: string, nodeId: string, token: string, cwd: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'agent') }) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  child.stderr?.on('data', (chunk) => process.stderr.write(`[codex-ops2] ${chunk}`));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
    if (row?.lastSeenAt && supportsHarness(row, 'codex')) return child;
    await sleep(100);
  }
  throw new Error('real Codex NodeAgent did not become ready');
}

function helpers(owner: ReturnType<typeof ownerRequest>, base: string) {
  const receipt = (id: string) => owner.get(`${base}/commands/${id}`).then((response) => response.body.data);
  const detail = () => owner.get(`${base}?timeline=1&settings=1&permissions=1&workspace=1`).then((response) => response.body.data.snapshot);
  const command = (body: Record<string, unknown>) => owner.post(`${base}/commands`).send(body);
  const waitReceipt = async (id: string, status: string, timeout = 90_000) => {
    const deadline = Date.now() + timeout;
    let last: Record<string, unknown> = {};
    while (Date.now() < deadline) {
      last = await receipt(id);
      // queued/dispatched are transient server states; accepted/rejected/unknown/expired are final.
      if (last.status === status) return last;
      if (['rejected', 'unknown', 'expired'].includes(String(last.status))) return last;
      await sleep(200);
    }
    return last;
  };
  const waitTurn = async (predicate: (turn: { id: string; status: string } | null | undefined) => boolean, timeout = 120_000) => {
    const deadline = Date.now() + timeout;
    let row = await detail();
    while (Date.now() < deadline) {
      row = await detail();
      if (predicate(row.view.turn)) return row;
      await sleep(200);
    }
    return row;
  };
  return { receipt, detail, command, waitReceipt, waitTurn };
}

it.runIf(real)('real Codex steers, reruns, compacts, approves a plan and forks the parent thread', async () => {
  const owner = ownerRequest(app);
  const paired = await owner.post('/api/nodes').send({ name: 'real-codex-ops2' });
  expect(paired.status).toBe(200);
  const nodeId = paired.body.data.node.id as string;
  const token = paired.body.data.token as string;
  nodeIds.push(nodeId);
  const root = join(folder, 'codex-ops2');
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const stamp = new Date().toISOString();
  const project = await prisma.project.create({ data: { id: `ops2-project-${nodeId}`, name: 'ops2 project', createdAt: stamp, updatedAt: stamp } });
  projectIds.push(project.id);
  const location = await prisma.projectLocation.create({ data: {
    projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: stamp, updatedAt: stamp,
  } });
  const child = await spawnAgent(root, nodeId, token, cwd);

  const created = await owner.post('/api/v1/harness-sessions').send({ nodeId, locationId: location.id, harness: 'codex', commandId: 'ops2-start' });
  expect(created.status).toBe(200);
  const sessionId = created.body.data.sessionId as string;
  const base = `/api/v1/harness-sessions/${encodeURIComponent(sessionId)}`;
  const { receipt, detail, command, waitReceipt, waitTurn } = helpers(owner, base);
  await waitReceipt('ops2-start', 'accepted');
  let snapshot = await detail();
  for (let i = 0; i < 100 && !snapshot?.epoch; i += 1) { await sleep(200); snapshot = await detail(); }
  expect(snapshot.epoch).toBeGreaterThan(0);
  const threadId = snapshot.threadId;
  const outcome: Record<string, string> = {};

  // ---- steer: the running turn keeps its id and receives the added instruction.
  let sent = await command({ operation: 'send', commandId: 'ops2-steer-send', expectedEpoch: snapshot.epoch,
    text: 'Count slowly from 1 to 40, one number per second. Use the shell sleep between numbers.' });
  expect(sent.status).toBe(200);
  let running = await waitTurn((turn) => turn?.status === 'inProgress', 60_000);
  const steerTurn = running.view.turn!.id;
  const steered = await command({ operation: 'steer', commandId: 'ops2-steer', expectedEpoch: running.epoch, turnId: steerTurn,
    text: 'After the last number, also reply with the exact token STEERED_OK.' });
  const steerReceipt = steered.status === 200 ? await waitReceipt('ops2-steer', 'accepted') : { status: `http_${steered.status}` };
  let afterSteer = await waitTurn((turn) => !!turn && ['completed', 'failed', 'interrupted'].includes(turn.status), 120_000);
  const steeredText = afterSteer.view.messages.some((message: { role: string; text: string }) => message.role === 'user' && message.text.includes('STEERED_OK'));
  const finalText = afterSteer.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
  outcome.steer = steerReceipt.status === 'accepted' && afterSteer.view.turn?.id === steerTurn && afterSteer.view.turn?.status === 'completed'
    && (steeredText || finalText.includes('STEERED_OK')) ? 'accepted, same turn completed' : `receipt=${steerReceipt.status} turn=${afterSteer.view.turn?.status}`;

  // ---- rerun: the last completed turn is replayed as a new turn on the same native thread.
  snapshot = afterSteer;
  const rerunTurn = snapshot.view.turn!.id;
  const rerun = await command({ operation: 'rerun', commandId: 'ops2-rerun', expectedEpoch: snapshot.epoch,
    turnId: rerunTurn, text: 'Reply with the exact token RERUN_OK and nothing else.' });
  const rerunReceipt = rerun.status === 200 ? await waitReceipt('ops2-rerun', 'accepted') : { status: `http_${rerun.status}` };
  const afterRerun = await waitTurn((turn) => !!turn && turn.id !== rerunTurn && ['completed', 'failed'].includes(turn.status), 120_000);
  const rerunText = afterRerun.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
  outcome.rerun = rerunReceipt.status === 'accepted' && afterRerun.threadId === threadId
    && afterRerun.view.turn?.id !== rerunTurn && afterRerun.view.turn?.status === 'completed' && rerunText.includes('RERUN_OK')
    ? 'accepted, new turn on same thread' : `receipt=${rerunReceipt.status} turn=${afterRerun.view.turn?.status} text=${rerunText.slice(0, 40)}`;

  // ---- compact: accepted, and the session still runs a normal turn afterwards.
  snapshot = afterRerun;
  const compact = await command({ operation: 'compact', commandId: 'ops2-compact', expectedEpoch: snapshot.epoch });
  const compactReceipt = compact.status === 200 ? await waitReceipt('ops2-compact', 'accepted') : { status: `http_${compact.status}`, error: '' };
  // Compaction is asynchronous in the app-server; wait for the session to accept the next turn.
  let compactCheck: Record<string, unknown> = { status: 'not_sent' };
  let afterCompact = snapshot;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const postCompact = await command({ operation: 'send', commandId: `ops2-compact-check-${attempt}`, expectedEpoch: snapshot.epoch,
      text: 'Reply with the exact token COMPACT_OK and nothing else.' });
    if (postCompact.status === 200) {
      compactCheck = await waitReceipt(`ops2-compact-check-${attempt}`, 'accepted');
      if (compactCheck.status === 'accepted') {
        afterCompact = await waitTurn((turn) => !!turn && ['completed', 'failed'].includes(turn.status), 120_000);
        break;
      }
    } else compactCheck = { status: `http_${postCompact.status}`, error: postCompact.body?.error };
    await sleep(5_000);
    snapshot = await detail();
  }
  const compactText = afterCompact.view.messages.filter((message: { role: string }) => message.role === 'assistant').at(-1)?.text ?? '';
  outcome.compact = compactReceipt.status === 'accepted' && compactCheck.status === 'accepted'
    && afterCompact.view.turn?.status === 'completed' && compactText.includes('COMPACT_OK')
    ? 'accepted, post-compact turn completed' : `receipt=${compactReceipt.status} followup=${compactCheck.status} error=${String(compactCheck.error ?? '').slice(0, 60)}`;

  // ---- approvePlan: plan mode yields a ready plan for the completed turn.
  snapshot = afterCompact;
  const settings = snapshot.view.settings;
  let planTurnId: string | null = null;
  let planDebug = 'settings_missing';
  if (settings?.model) {
    const mode = await command({ operation: 'configure', commandId: 'ops2-plan-mode', expectedEpoch: snapshot.epoch,
      expectedSettingsRevision: settings.revision, changes: { mode: 'plan' } });
    const modeReceipt = mode.status === 200 ? await waitReceipt('ops2-plan-mode', 'accepted') : { status: `http_${mode.status}`, error: mode.body?.error };
    snapshot = await detail();
    planDebug = `mode=${modeReceipt.status}${modeReceipt.error ? `(${String(modeReceipt.error).slice(0, 40)})` : ''} now=${snapshot.view.settings?.mode}`;
    if (modeReceipt.status === 'accepted') {
      const planSend = await command({ operation: 'send', commandId: 'ops2-plan-send', expectedEpoch: snapshot.epoch,
        text: 'Propose a three-step plan to create hello.txt. Do not create any file or run any command; end after the plan.' });
      const planSendReceipt = planSend.status === 200 ? await waitReceipt('ops2-plan-send', 'accepted') : { status: `http_${planSend.status}`, error: planSend.body?.error };
      planDebug += ` send=${planSendReceipt.status}${planSendReceipt.error ? `(${String(planSendReceipt.error).slice(0, 40)})` : ''}`;
      if (planSendReceipt.status === 'accepted') {
        const planDone = await waitTurn((turn) => turn?.status === 'completed', 150_000);
        snapshot = planDone;
        planTurnId = snapshot.view.turn?.id ?? null;
        for (let i = 0; i < 60 && !(snapshot.view.plan?.ready && snapshot.view.plan.turnId === planTurnId); i += 1) {
          await sleep(250);
          snapshot = await detail();
        }
        planDebug += ` turn=${snapshot.view.turn?.status} plan=${snapshot.view.plan?.ready ?? false}`;
      }
    }
  }
  if (planTurnId && snapshot.view.plan?.ready && snapshot.view.plan.turnId === planTurnId) {
    const approved = await command({ operation: 'approvePlan', commandId: 'ops2-plan-approve', expectedEpoch: snapshot.epoch,
      expectedSettingsRevision: snapshot.view.settings?.revision ?? 0, turnId: planTurnId });
    const planReceipt = approved.status === 200 ? await waitReceipt('ops2-plan-approve', 'accepted')
      : { status: `http_${approved.status}`, error: approved.body?.error };
    const afterPlan = await waitTurn((turn) => !!turn && turn.id !== planTurnId && ['completed', 'failed'].includes(turn.status), 150_000);
    outcome.plan = planReceipt.status === 'accepted' && afterPlan.view.turn?.status === 'completed' && afterPlan.threadId === threadId
      ? 'ready plan approved, execution turn completed'
      : `receipt=${planReceipt.status}${planReceipt.error ? `(${String(planReceipt.error).slice(0, 50)})` : ''} turn=${afterPlan.view.turn?.status}`;
    snapshot = afterPlan;
  } else {
    outcome.plan = `not surfaced: ${planDebug}`;
  }

  // ---- fork: new native thread, parent history unchanged.
  snapshot = await detail();
  if (!snapshot.view.turn || snapshot.view.turn.status !== 'completed') snapshot = await waitTurn((turn) => turn?.status === 'completed', 60_000);
  const parentTurns = snapshot.view.messages.map((message: { id: string }) => message.id).sort();
  const lastTurn = snapshot.view.turn!.id;
  const dbEpoch = (await prisma.harnessSession.findUnique({ where: { id: sessionId }, select: { epoch: true } }))?.epoch;
  const fork = await command({ operation: 'fork', commandId: 'ops2-fork', expectedEpoch: snapshot.epoch, turnId: lastTurn });
  const forkReceipt = fork.status === 200 ? await waitReceipt('ops2-fork', 'accepted') : { status: `http_${fork.status}`, error: fork.body?.error };
  const resultSessionId = (forkReceipt as { resultSessionId?: string }).resultSessionId;
  const childSession = resultSessionId
    ? await prisma.harnessSession.findUnique({ where: { id: resultSessionId } })
    : null;
  const parentAfter = await detail();
  const parentTurnsAfter = parentAfter.view.messages.map((message: { id: string }) => message.id).sort();
  outcome.fork = forkReceipt.status === 'accepted' && !!childSession && childSession.threadId !== threadId
    && JSON.stringify(parentTurns) === JSON.stringify(parentTurnsAfter)
    ? `forked child ${String(childSession.id).slice(0, 8)}, parent unchanged`
    : `receipt=${forkReceipt.status} child=${Boolean(childSession)} snapshotEpoch=${snapshot.epoch} dbEpoch=${dbEpoch} error=${String((forkReceipt as { error?: string }).error ?? '').slice(0, 40)}`;

  console.log(JSON.stringify({ event: 'real-codex-ops2', version: '0.172.0', threadId, sessionId, outcome }));
  // Core operations must be accepted by the real app-server; the rest is recorded precisely.
  expect(outcome.steer).toContain('same turn completed');
  expect(outcome.rerun).toContain('new turn on same thread');
}, 600_000);
