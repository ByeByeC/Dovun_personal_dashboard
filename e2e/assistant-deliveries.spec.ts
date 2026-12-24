import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { APIResponse } from '@playwright/test';
import { test, expect } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';
import { HARNESS_FEATURE, HARNESS_LIBRARY_FEATURE, HARNESS_WORKSPACE_FEATURE, type HarnessLibraryLease } from '../server/src/node-agent/harness-protocol.js';
import { NODE_PROTOCOL_VERSION } from '../server/src/node-agent/protocol.js';

const api = process.env.E2E_API_URL!;
const now = () => new Date().toISOString();
test.skip(process.env.DOVUN_ITEM23_REAL_FIXTURE !== '1', 'Requires isolated browser fixture');
async function data<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), 'HTTP ' + response.status()).toBe(true);
  return (await response.json()).data;
}
async function clearWork() {
  expect(new URL(api).hostname).toBe('127.0.0.1');
  expect(process.env.E2E_DATABASE_URL).toMatch(/e2e\/.data\/item23-.+\.db$/);
  await db.harnessDispatchPlan.deleteMany();
  await db.workAttemptFinalResult.deleteMany();
  await db.workAttemptEvidence.deleteMany();
  await db.workActivityReview.deleteMany();
  await db.workAttempt.updateMany({ data: { continuationOfId: null } });
  await db.workAttempt.deleteMany();
  await db.harnessDispatch.deleteMany();
  await db.workRequest.updateMany({ data: { previousRequestId: null } });
  await db.workRequest.deleteMany();
  await db.harnessCommand.deleteMany();
  await db.harnessSession.deleteMany();
}
test.afterAll(async () => { await clearWork(); await db.$disconnect(); });

test('个人原话 → 工作助手 → 本人决定 → 原线程交付', async ({ page, request }, info) => {
  await clearWork();
  await resetE2eDatabase();
  const status = await data(await request.get(api + '/api/v1/sync/status'));
  expect(status).toMatchObject({ mode: 'local', bound: false });
  const mobile = info.project.name === 'mobile';
  if (mobile) await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(theme => localStorage.setItem('dovun.theme', theme), mobile ? 'dark' : 'light');
  await data(await request.patch(api + '/api/settings', { data: {
    baseUrl: 'http://127.0.0.1:' + process.env.E2E_MOCK_PORT + '/v1', model: 'mock-model', apiKey: 'fixture',
  } }));
  const personal = page.getByTestId('personal-assistant');
  async function enter() {
    await page.goto('/#/today');
    if (mobile) await page.getByRole('button', { name: '主导航', exact: true }).first().click();
    await page.getByRole('button', { name: '个人助手', exact: true }).click();
    await expect(personal).toBeVisible();
  }
  async function send(question: string) {
    await personal.getByLabel('向 AI 提问').fill(question);
    await personal.getByRole('button', { name: '发送', exact: true }).click();
    await expect(personal.getByText(question, { exact: true })).toBeVisible();
  }
  await enter();
  await send('记住：我习惯周六早上去图书馆');
  await expect(personal).toContainText('个人私有');
  await send('有哪些助手？');
  await expect(personal).toContainText('学习助手负责学习主题');
  await send('添加任务：周六归还图书');
  await personal.getByRole('button', { name: '确认加入收集箱' }).click();
  await expect(personal.getByText(/已保存，变更编号/)).toHaveCount(1);
  await send('保存资料：读书会在二楼集合');
  await personal.getByRole('button', { name: '确认保存到资料库' }).click();
  await expect(personal.getByText(/已保存，变更编号/)).toHaveCount(2);
  expect(await db.task.count({ where: { title: '周六归还图书' } })).toBe(1);
  expect(await db.material.count({ where: { title: '读书会在二楼集合' } })).toBe(1);
  await page.reload();
  await expect(personal.getByText(/已保存，变更编号/)).toHaveCount(2);
  await page.screenshot({ path: info.outputPath('00-personal.png') });
  expect(await db.workRequest.count()).toBe(0);
  const cwd = info.outputPath('reading-club');
  await mkdir(cwd, { recursive: true });
  const project = await db.project.create({ data: { name: '读书会', createdAt: now(), updatedAt: now() } });
  const { node, token } = await data<{ node: { id: string }; token: string }>(
    await request.post(api + '/api/nodes', { data: { name: '书房电脑' } }));
  const location = await db.projectLocation.create({ data: { nodeId: node.id, projectId: project.id, path: cwd,
    status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now() } });
  // A current executor takes one kind of lease for its sessions and for the questions the app asks
  // about the computer, such as which projects its Harness reports before a card offers them.
  const headers = { Authorization: 'Node ' + token, 'X-Dovun-Node-Features': HARNESS_FEATURE,
    'X-Dovun-Harness-Library': HARNESS_LIBRARY_FEATURE, 'X-Dovun-Harness-Workspace': HARNESS_WORKSPACE_FEATURE };
  const capabilities = { protocol: NODE_PROTOCOL_VERSION, platform: 'darwin', version: 'fixture', providers: [],
    allowedRoots: [cwd], harnessSessions: HARNESS_FEATURE, harnessWorkspace: HARNESS_WORKSPACE_FEATURE,
    harnessLibrary: HARNESS_LIBRARY_FEATURE, harnessKinds: ['codex'] };
  const lease = async () => {
    const body = await request.post(api + '/api/v1/node/lease', { headers, data: { capabilities, activeJobIds: [], max: 1 } })
      .then(data<{ harnesses?: HarnessLibraryLease[]; harnessReads?: { id: string; kind: string }[] }>);
    for (const read of body.harnessReads ?? []) await request.post(api + '/api/v1/node/harness-library/' + read.id,
      { headers, data: { projects: [{ cwd, name: project.name }], threads: [], nextCursor: null } });
    return body;
  };
  await lease();
  // A delegation only targets the authorized workspace. The card that authorizes it is covered by
  // personal-assistant.spec.ts, so seed the owner's grant.
  const { timelineId } = await data<{ timelineId: string }>(await request.get(api + '/api/personal'));
  await db.personalWorkspaceGrant.create({ data: {
    timelineId, nodeId: node.id, locationId: location.id, path: cwd, projectName: project.name, nodeName: '书房电脑',
    pairingRevision: 1, revision: 1, status: 'active', createdAt: now(),
  } });
  const instruction = '请让 Codex 在读书会项目里整理报名表，按日期汇总人数';
  await send(instruction);
  await expect.poll(async () => (await lease()).harnessReads?.length ?? 0, { timeout: 15000 }).toBeGreaterThan(0);
  const confirm = personal.getByRole('button', { name: '确认交办' });
  await expect(confirm).toBeVisible({ timeout: 12000 });
  await confirm.dispatchEvent('click');
  expect(await db.workRequest.count()).toBe(0);
  await confirm.click();
  const card = page.getByTestId('assistant-delivery');
  await expect(card).toContainText('等待电脑');
  let sessionId = '';
  async function command(operation: string) {
    let result = { commandId: '', text: '' };
    await expect.poll(async () => {
      const harness = (await lease()).harnesses?.find(row => row.commands.some(item => item.command.operation === operation));
      const sent = harness?.commands.find(item => item.command.operation === operation);
      if (!harness || !sent) return false;
      if (sessionId) expect(harness.sessionId).toBe(sessionId);
      sessionId = harness.sessionId;
      result = { ...result, ...sent.command };
      return true;
    }, { timeout: 15000 }).toBe(true);
    return result;
  }
  const sync = (frame: object) => request.post(api + '/api/v1/node/harness-sessions/' + sessionId + '/sync',
    { headers, data: frame }).then(data);
  const accept = (commandId: string) => sync({ type: 'receipt', commandId, status: 'accepted' });
  const snapshot = (seq: number, sent?: { commandId: string; text: string }, text?: string) => {
    const turnId = 'reading-' + seq;
    return sync({ type: 'snapshot', threadId: 'reading-thread', epoch: 1, seq, view: {
      messages: sent ? [
        { id: 'owner-' + seq, role: 'user', turnId, clientCommandId: sent.commandId, text: sent.text },
        { id: 'worker-' + seq, role: 'assistant', turnId, phase: 'final_answer', text },
      ] : [], turn: sent ? { id: turnId, status: 'completed' } : null, approvals: [], error: null,
    } });
  };
  const start = await command('start');
  await accept(start.commandId);
  await snapshot(1);
  const first = await command('send');
  expect(first.text).toContain(instruction);
  expect(first.text).not.toContain('图书馆');
  await accept(first.commandId);
  const question = JSON.stringify({ dovun: 'decision.v1', question: '候补读者计入总人数吗？', options: ['单独列出', '一起统计'] });
  await snapshot(2, first, question);
  await expect(page.getByText('工作助手有一件事等你决定', { exact: true })).toBeVisible();
  await expect(card).toContainText('等你决定', { timeout: 10000 });
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('01-decision.png') });
  await page.goto('/#/chat');
  if (process.env.E2E_DATABASE_FILE?.startsWith('item23-restart-')) {
    const file = process.env.E2E_DATABASE_URL!.slice(5);
    const pid = () => readFile(file + '.ready', 'utf8').catch(() => '');
    const before = await pid();
    expect(before).toMatch(/^\d+$/);
    await writeFile(file + '.restart', '', { flag: 'wx' });
    await expect.poll(async () => { const after = await pid(); return !!after && after !== before; }, { timeout: 45000 }).toBe(true);
    expect(await data(await request.get(api + '/api/v1/sync/status'))).toMatchObject({ mode: 'local', bound: false });
    const requestId = (await db.workRequest.findFirstOrThrow()).id;
    const recovered = await data(await request.get(api + '/api/v1/work-requests/' + requestId + '/delivery'));
    expect(recovered).toMatchObject({ phase: 'decision', commandId: first.commandId, worker: { sessionId } });
    console.log('Recovered decision from isolated API', before, '→', await pid());
    expect((await lease()).harnesses?.flatMap(row => row.commands) ?? []).toHaveLength(0);
    await snapshot(2, first, question);
  }
  await page.reload();
  await page.goto('/#/runs?tab=activities');
  await page.getByRole('button', { name: /读书会项目里整理报名表/ }).click();
  await expect(card).toContainText('候补读者计入总人数吗？');
  await expect(page.getByText('还没有工作活动。')).toHaveCount(0);
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('01b-inbox.png') });
  await card.getByRole('button', { name: '选择「单独列出」并继续' }).click();
  const next = await command('send');
  expect(next.commandId).not.toBe(first.commandId);
  expect(next.text).toContain('本人决定：单独列出');
  await accept(next.commandId);
  const final = '12 月 19 日报名 18 人，候补 3 人。已核对报名表第 2 至 22 行。';
  await snapshot(3, next, final);
  await page.getByText('工作助手收到了执行结果', { exact: true }).waitFor();
  await page.getByRole('button', { name: '查看交付', exact: true }).last().click();
  await expect(page).toHaveURL(/tab=activities&delivery=/);
  await expect(card).toContainText(final);
  await snapshot(2, first, question);
  await enter();
  await expect(card).toContainText(final, { timeout: 12000 });
  await card.getByText('查看交代与证据').click();
  await expect(card).toContainText(createHash('sha256').update(final).digest('hex'));
  await expect(card).toContainText('worker-3');
  await expect(card).toContainText('worker-2');
  await expect(card).toContainText('候补读者计入总人数吗？');
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('02-return.png') });
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await db.workRequest.count()).toBe(1);
  expect(await db.workAttempt.count()).toBe(2);
  expect(await db.harnessSession.count()).toBe(1);
  expect((await lease()).harnesses?.flatMap(row => row.commands) ?? []).toHaveLength(0);
});
