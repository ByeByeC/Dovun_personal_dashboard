import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import ownerRequest from './test-auth.js';
import { ownerActor } from './application/security.js';
import { authorizeWorkDispatchPlan, createWorkDispatchPlan, runWorkDispatchOnce } from './application/work-dispatch.js';
import { createWorkRequest, readWorkReceipt } from './application/work-requests.js';
import { supportsHarness } from './application/harness-sessions.js';
import type { HarnessKind } from './node-agent/harness-protocol.js';

const api = (path: string) => `/api/v1${path}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let origin = '';
let server: Server;
const children: ChildProcess[] = [];
const nodeIds: string[] = [];
const projectIds: string[] = [];
const conversationIds: string[] = [];
const messageIds: string[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-final-node-'));
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => { child.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
  }
  await prisma.workAttemptFinalResult.deleteMany({});
  await prisma.workAttemptEvidence.deleteMany({});
  await prisma.workAttempt.deleteMany({});
  await prisma.harnessDispatch.deleteMany({});
  await prisma.harnessDispatchPlan.deleteMany({});
  await prisma.harnessCommand.deleteMany({ where: { session: { nodeId: { in: nodeIds } } } });
  await prisma.harnessSession.deleteMany({ where: { nodeId: { in: nodeIds } } });
  await prisma.workRequest.deleteMany({});
  await prisma.projectLocation.deleteMany({ where: { projectId: { in: projectIds } } });
  await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
  await prisma.agentNode.deleteMany({ where: { id: { in: nodeIds } } });
  await prisma.message.deleteMany({ where: { id: { in: messageIds } } });
  await prisma.conversation.deleteMany({ where: { id: { in: conversationIds } } });
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

type AdapterSpec = {
  harness: HarnessKind;
  prompt: string;
  expected: string;
  env: (root: string) => Promise<Record<string, string>>;
  cleanup?: () => Promise<void>;
};

async function runAdapter(spec: AdapterSpec, activity = false) {
  const name = `final-${spec.harness}`;
  const owner = ownerRequest(app);
  const node = await owner.post('/api/nodes').send({ name: `${name} node` });
  expect(node.status).toBe(200);
  const nodeId = node.body.data.node.id as string;
  nodeIds.push(nodeId);
  const token = node.body.data.token as string;
  const timestamp = new Date().toISOString();
  const root = join(folder, `${name}-${nodeId}`);
  const cwd = join(root, 'project');
  await mkdir(cwd, { recursive: true });
  const project = await prisma.project.create({ data: { id: `${name}-project-${nodeId}`, name: `${name} project`, createdAt: timestamp, updatedAt: timestamp } });
  projectIds.push(project.id);
  await prisma.projectLocation.create({ data: { projectId: project.id, nodeId, path: cwd, status: 'verified', createdAt: timestamp, updatedAt: timestamp } });
  const conversationId = `${name}-conversation-${nodeId}`;
  const messageId = `${name}-message-${nodeId}`;
  conversationIds.push(conversationId);
  messageIds.push(messageId);
  await prisma.conversation.create({ data: { id: conversationId, identityId: 'work', createdAt: timestamp, updatedAt: timestamp } });
  const userPrompt = activity ? spec.prompt : `${spec.prompt} 在 ${name} project 用 ${spec.harness} 执行`;
  await prisma.message.create({ data: { id: messageId, conversationId, role: 'user', content: userPrompt, createdAt: timestamp } });
  const runId = `${name}-run-${nodeId}`;
  await prisma.agentRun.create({ data: {
    id: runId, conversationId, sourceUserMessageId: messageId,
    requestKey: `${name}-key-${nodeId}`, requestHash: `${name}-hash-${nodeId}`, state: 'completed',
    contextJson: JSON.stringify({
      schemaVersion: 2, identityId: 'work', page: 'chat', scope: { kind: 'inbox' }, taskId: null, materialId: null,
      selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null,
    }), modelMessagesJson: '[]', cursorJson: '{}', createdAt: timestamp, updatedAt: timestamp,
  } });
  const env = await spec.env(root);
  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../test/final-result-node-agent-child.mjs', import.meta.url))], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      env: {
        ...process.env, ...env,
        DOVUN_CHILD_NODE_CONFIG: JSON.stringify({ server: origin, token, roots: [cwd], dataDir: join(root, 'child-node') }),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    children.push(child);
    child.stderr?.on('data', (chunk) => process.stderr.write(`[${spec.harness}-child] ${chunk}`));
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const row = await prisma.agentNode.findUnique({ where: { id: nodeId } });
      if (row && row.lastSeenAt && supportsHarness(row, spec.harness)) break;
      await sleep(100);
    }
    const ready = await prisma.agentNode.findUniqueOrThrow({ where: { id: nodeId } });
    expect(supportsHarness(ready, spec.harness)).toBe(true);

    let workRequestId = '';
    if (activity) {
      const request = await createWorkRequest(ownerActor, {
        requestId: `activity-${spec.harness}-${nodeId}`,
        source: { kind: 'conversation', conversationId, messageId },
        brief: { instruction: userPrompt, scope: '', acceptance: '' },
        target: { nodeId, locationId: (await prisma.projectLocation.findFirstOrThrow({ where: { projectId: project.id, nodeId } })).id, harness: spec.harness },
        tracking: 'activity',
      });
      const plan = await owner.post(`/api/v1/work-activities/${request.id}/plans`).send({ action: 'first_send' });
      expect(plan.status).toBe(200);
      const authorized = await owner.post(`/api/v1/work-activities/plans/${plan.body.data.planId}/authorize`).send({ planHash: plan.body.data.planHash });
      expect(authorized.status).toBe(200);
      workRequestId = authorized.body.data.workRequestId as string;
    } else {
      const plan = await createWorkDispatchPlan(ownerActor, {
        conversationId, messageId, harness: spec.harness, nodeId, locationId: (await prisma.projectLocation.findFirstOrThrow({ where: { projectId: project.id, nodeId } })).id,
      }, { runId });
      if (!('planId' in plan)) console.log('PLAN-DEBUG', spec.harness, JSON.stringify(plan));
      expect('planId' in plan).toBe(true);
      const planId = 'planId' in plan ? plan.planId : undefined;
      if (!planId) throw new Error('expected dispatch plan');
      const planRow = await prisma.harnessDispatchPlan.findUniqueOrThrow({ where: { id: planId } });
      const authorized = await authorizeWorkDispatchPlan(ownerActor, planId, { conversationId, planHash: planRow.planHash });
      workRequestId = authorized.workRequestId!;
    }
    expect(workRequestId).toBeTruthy();
    const end = Date.now() + 25_000;
    let receipt: Awaited<ReturnType<typeof readWorkReceipt>> | null = null;
    while (Date.now() < end) {
      await runWorkDispatchOnce();
      receipt = await readWorkReceipt(ownerActor, workRequestId);
      if (receipt.attempts[0]?.finalResult) break;
      await sleep(120);
    }
    const result = receipt?.attempts[0]?.finalResult as { text?: string; commandId?: string; nativeTurnId?: string; nativeMessageId?: string; source?: string; resultId?: string } | undefined;
    expect(result).toMatchObject({ text: expect.stringContaining(spec.expected), commandId: expect.any(String), nativeTurnId: expect.any(String), nativeMessageId: expect.any(String), source: expect.any(String) });
    expect(result?.resultId).toMatch(/^[a-f0-9]{64}$/);
    const route = await owner.get(api(`/work-requests/${workRequestId}/receipt`));
    expect(route.status).toBe(200);
    expect(route.body.data.attempts[0].finalResult).toMatchObject({ resultId: result!.resultId, text: result!.text });
    return result;
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => { child!.once('exit', () => resolve()); setTimeout(resolve, 3_000); });
    }
    await spec.cleanup?.();
  }
}

it('delivers a Codex final result through a real NodeAgent subprocess and receipt route', async () => {
  const root = join(folder, 'codex-env');
  await mkdir(join(root, 'home'), { recursive: true });
  const result = await runAdapter({
    harness: 'codex', prompt: '完成测试：最终结果', expected: '完成测试：最终结果',
    env: async (base) => {
      const home = join(base, 'home');
      const library = join(base, 'library');
      await mkdir(home, { recursive: true });
      await mkdir(library, { recursive: true });
      return {
        DOVUN_CODEX_BIN: fileURLToPath(new URL('../test/stub-harness-codex.mjs', import.meta.url)),
        CODEX_HOME: home, HARNESS_TEST_LIBRARY: library,
        HARNESS_TEST_HISTORY: join(base, 'history.json'), HARNESS_TEST_CALLS: join(base, 'calls'),
      };
    },
  });
  expect(result?.text).toContain('完成测试：最终结果');
}, 45_000);

it('delivers an existing activity first-send final result through the same NodeAgent child', async () => {
  const result = await runAdapter({
    harness: 'codex', prompt: '完成测试：活动最终结果', expected: '完成测试：活动最终结果',
    env: async (base) => {
      const home = join(base, 'home');
      const library = join(base, 'library');
      await mkdir(home, { recursive: true });
      await mkdir(library, { recursive: true });
      return {
        DOVUN_CODEX_BIN: fileURLToPath(new URL('../test/stub-harness-codex.mjs', import.meta.url)),
        CODEX_HOME: home, HARNESS_TEST_LIBRARY: library,
        HARNESS_TEST_HISTORY: join(base, 'history.json'), HARNESS_TEST_CALLS: join(base, 'calls'),
      };
    },
  }, true);
  expect(result?.text).toContain('完成测试：活动最终结果');
}, 45_000);

it('delivers a Claude stream-json final result through the subprocess', async () => {
  const result = await runAdapter({
    harness: 'claude', prompt: 'Claude 最终结果', expected: 'Claude 已回复',
    env: async (base) => {
      const config = join(base, 'claude-config');
      await mkdir(config, { recursive: true });
      return {
        DOVUN_CLAUDE_BIN: fileURLToPath(new URL('../test/stub-harness-claude.mjs', import.meta.url)),
        CLAUDE_CONFIG_DIR: config, HARNESS_TEST_CLAUDE_CALLS: join(base, 'claude-calls'),
      };
    },
  });
  expect(result?.text).toContain('Claude 已回复');
}, 45_000);

it('delivers a Kimi ACP final result through the subprocess', async () => {
  const result = await runAdapter({
    harness: 'kimi', prompt: 'Kimi 最终结果', expected: 'Kimi stub 记得 Kimi 最终结果',
    env: async (base) => {
      const home = join(base, 'kimi-home');
      await mkdir(home, { recursive: true });
      return {
        DOVUN_KIMI_BIN: fileURLToPath(new URL('../test/stub-kimi-acp.mjs', import.meta.url)),
        KIMI_CODE_HOME: home, HARNESS_TEST_KIMI_STORE: join(base, 'kimi-store.json'),
      };
    },
  });
  expect(result?.text).toContain('Kimi stub 记得');
}, 45_000);

it('delivers a ZCode V4 final result through the subprocess', async () => {
  const result = await runAdapter({
    harness: 'zcode', prompt: 'ZCode 最终结果', expected: 'ZCode remembers',
    env: async (base) => {
      const data = join(base, 'zcode-data');
      const database = join(base, 'zcode.db');
      const store = join(base, 'zcode-store.json');
      await mkdir(data, { recursive: true });
      const db = new DatabaseSync(database);
      db.exec('CREATE TABLE session_runtime_presence (session_id TEXT, process_id INTEGER)');
      db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, permission TEXT, time_deleted INTEGER)');
      db.close();
      await writeFile(store, '[]');
      return {
        DOVUN_ZCODE_BIN: fileURLToPath(new URL('../test/stub-harness-zcode.mjs', import.meta.url)),
        ZCODE_SESSION_DB_PATH: database, ZCODE_DATA_BASE_DIR: data, HARNESS_TEST_ZCODE_STORE: store,
      };
    },
  });
  expect(result?.text).toContain('ZCode remembers');
}, 45_000);

it('delivers a Grok ACP final result through the subprocess', async () => {
  const result = await runAdapter({
    harness: 'grok', prompt: 'Grok 最终结果', expected: 'Kimi stub 记得 Grok 最终结果',
    env: async (base) => ({
      DOVUN_GROK_BIN: fileURLToPath(new URL('../test/stub-kimi-acp.mjs', import.meta.url)),
      HARNESS_TEST_KIMI_STORE: join(base, 'grok-store.json'),
    }),
  });
  expect(result?.text).toContain('Kimi stub 记得');
}, 45_000);

it('delivers a DSH ACP final result through the subprocess', async () => {
  const result = await runAdapter({
    harness: 'dsh', prompt: 'DSH 最终结果', expected: 'DSH stub 记得 DSH 最终结果',
    env: async (base) => {
      const home = join(base, 'dsh-home');
      await mkdir(home, { recursive: true });
      return {
        DOVUN_DSH_BIN: fileURLToPath(new URL('../test/stub-dsh-acp.mjs', import.meta.url)),
        DSH_HOME: home, HARNESS_TEST_DSH_STORE: join(base, 'dsh-store.json'),
      };
    },
  });
  expect(result?.text).toContain('DSH stub 记得');
}, 45_000);

it('delivers an OpenCode HTTP/SSE final result through the subprocess', async () => {
  const result = await runAdapter({
    harness: 'opencode', prompt: 'OpenCode 最终结果', expected: 'OpenCode stub 记得 OpenCode 最终结果',
    env: async (base) => {
      const store = join(base, 'opencode-store.json');
      const service = spawn(process.execPath, [fileURLToPath(new URL('../test/stub-opencode-service.mjs', import.meta.url)), '--port=0'], {
        env: { ...process.env, HARNESS_TEST_OPENCODE_STORE: store }, stdio: ['ignore', 'pipe', 'inherit'],
      });
      children.push(service);
      const port = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('OpenCode stub port timeout')), 5_000);
        service.stdout!.on('data', (chunk) => {
          const match = /"port":(\d+)/.exec(String(chunk));
          if (match) { clearTimeout(timer); resolve(Number(match[1])); }
        });
      });
      return {
        OPENCODE_SERVICE_URL: `http://127.0.0.1:${port}`,
        OPENCODE_BIN: fileURLToPath(new URL('../test/stub-opencode-service.mjs', import.meta.url)),
        HARNESS_TEST_OPENCODE_STORE: store,
      };
    },
    cleanup: async () => undefined,
  });
  expect(result?.text).toContain('OpenCode stub 记得');
}, 60_000);
