import { mkdir } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';
import { test, expect } from './fixtures.js';
import { e2eDatabase as db, resetE2eDatabase } from './database.js';
import { HARNESS_FEATURE, HARNESS_LIBRARY_FEATURE, HARNESS_WORKSPACE_FEATURE, type HarnessLibraryLease } from '../server/src/node-agent/harness-protocol.js';
import { NODE_PROTOCOL_VERSION } from '../server/src/node-agent/protocol.js';
import { hubCsrf, hubOrigin, hubSession } from './bound-desktop-fixture.mjs';

const api = process.env.E2E_API_URL!;
const mock = 'http://127.0.0.1:' + process.env.E2E_MOCK_PORT + '/v1';
const now = () => new Date().toISOString();
test.skip(process.env.DOVUN_BOUND_DESKTOP_FIXTURE !== '1', 'Requires the bound desktop fixture');

/** The Hub owner session the launcher seeds. Its CSRF value is derived from the session the same way the server does. */
const hubOwner = { Cookie: 'dovun_session=' + hubSession, 'X-CSRF-Token': hubCsrf, Origin: hubOrigin };

test('已绑定桌面：第一次确认先要信任，Hub 拥有者批准后原卡重试成功，交办经 Hub 租约执行', async ({ page, request, playwright }, info) => {
  // The page is the desktop app: it talks to the bound local server only. The Hub is reached directly,
  // with its own owner session, the way its owner reaches it from the web app.
  const hubDb = new PrismaClient({ datasourceUrl: process.env.E2E_HUB_DATABASE_URL! });
  const hub = await playwright.request.newContext({ baseURL: hubOrigin });
  // An executor is not a browser: it sends no origin, cookie or CSRF header at all.
  const executor = await playwright.request.newContext({ baseURL: hubOrigin, extraHTTPHeaders: {} });
  try {
    await resetE2eDatabase();
    expect(await (await request.get(api + '/api/v1/sync/status')).json()).toMatchObject({ data: { mode: 'local', bound: true } });
    const workspaceId = (await (await hub.get('/api/v1/sync/identity', { headers: hubOwner })).json()).data.workspaceId;
    expect(typeof workspaceId).toBe('string');
    const asHubOwner = { ...hubOwner, 'X-Dovun-Workspace-Id': workspaceId };
    const hubStatus = await hub.get('/api/v1/sync/status', { headers: asHubOwner });
    expect(hubStatus.status(), await hubStatus.text()).toBe(200);
    expect((await hubStatus.json()).data).toMatchObject({ mode: 'server', bound: false });
    // The bound desktop's assistant runs on the Hub, so the Hub is what asks the model.
    const settings = await hub.patch('/api/settings', { headers: asHubOwner, data: { baseUrl: mock, model: 'mock-model', apiKey: 'fixture' } });
    expect(settings.status(), await settings.text()).toBe(200);

    await page.addInitScript(() => localStorage.setItem('dovun.theme', 'light'));
    const personal = page.getByTestId('personal-assistant');
    async function send(question: string) {
      await personal.getByLabel('向 AI 提问').fill(question);
      await personal.getByRole('button', { name: '发送', exact: true }).click();
      await expect(personal.getByText(question, { exact: true })).toBeVisible();
    }
    await page.goto('/#/today');
    await page.getByRole('button', { name: '个人助手', exact: true }).click();
    await expect(personal).toBeVisible();

    // Confirming a note is the owner's confirmation too. Nobody has approved this desktop yet, so the Hub
    // refuses and the card says where to approve it.
    const title = '绑定桌面加入收集箱';
    await send('添加任务：' + title);
    const confirmNote = personal.getByRole('button', { name: '确认加入收集箱' });
    await expect(confirmNote).toBeVisible({ timeout: 12000 });
    await confirmNote.click();
    await expect(personal.getByRole('alert')).toContainText('这台桌面还没有确认许可');
    const pending = await hubDb.desktopDispatchTrust.findFirstOrThrow({ where: { state: 'pending' } });
    expect(await hubDb.task.count({ where: { title } })).toBe(0);
    await page.screenshot({ path: info.outputPath('01-trust-required.png') });
    // The Hub owner approves this desktop and key. Registering the key has already asked the page to drop
    // what it remembers about the binding, so this retry is also what proves it asks again before writing.
    const approved = await hub.post('/api/v1/work-dispatch-authority/desktop-trusts/' + pending.id + '/approve',
      { headers: asHubOwner, data: { workspaceId } });
    expect(approved.status(), await approved.text()).toBe(200);
    await confirmNote.click();
    await expect(personal.getByText(/已保存，变更编号/)).toHaveCount(1);
    expect(await hubDb.task.count({ where: { title } })).toBe(1);
    expect(await db.task.count({ where: { title } })).toBe(0);

    // A computer paired with the Hub reports one project. The owner's authorization is seeded; its card is
    // covered by personal-assistant.spec.ts.
    const cwd = info.outputPath('reading-club');
    await mkdir(cwd, { recursive: true });
    const paired = await hub.post('/api/nodes', { headers: asHubOwner, data: { name: '书房电脑' } });
    expect(paired.status(), await paired.text()).toBe(200);
    const { node, token } = (await paired.json()).data as { node: { id: string }; token: string };
    const project = await hubDb.project.create({ data: { name: '读书会', createdAt: now(), updatedAt: now() } });
    const location = await hubDb.projectLocation.create({ data: { nodeId: node.id, projectId: project.id, path: cwd,
      status: 'verified', verifiedAt: now(), createdAt: now(), updatedAt: now() } });
    // A current executor takes one kind of lease for its sessions and for the questions the Hub asks
    // about the computer, such as which projects its Harness reports before a card offers them.
    const nodeHeaders = { Authorization: 'Node ' + token, 'X-Dovun-Node-Features': HARNESS_FEATURE,
      'X-Dovun-Harness-Library': HARNESS_LIBRARY_FEATURE, 'X-Dovun-Harness-Workspace': HARNESS_WORKSPACE_FEATURE };
    const capabilities = { protocol: NODE_PROTOCOL_VERSION, platform: 'darwin', version: 'fixture', providers: [],
      allowedRoots: [cwd], harnessSessions: HARNESS_FEATURE, harnessWorkspace: HARNESS_WORKSPACE_FEATURE,
      harnessLibrary: HARNESS_LIBRARY_FEATURE, harnessKinds: ['codex'] };
    const lease = async () => {
      const leased = await executor.post('/api/v1/node/lease', { headers: nodeHeaders, data: { capabilities, activeJobIds: [], max: 1 } });
      const body = (await leased.json()).data as { harnesses?: HarnessLibraryLease[]; harnessReads?: { id: string; kind: string }[] } | null;
      expect(body, 'node lease: ' + leased.status()).not.toBeNull();
      for (const read of body.harnessReads ?? []) await executor.post('/api/v1/node/harness-library/' + read.id,
        { headers: nodeHeaders, data: { projects: [{ cwd, name: project.name }], threads: [], nextCursor: null } });
      return body;
    };
    await lease();
    const { timelineId } = (await (await hub.get('/api/personal', { headers: asHubOwner })).json()).data as { timelineId: string };
    await hubDb.personalWorkspaceGrant.create({ data: {
      timelineId, nodeId: node.id, locationId: location.id, path: cwd, projectName: project.name, nodeName: '书房电脑',
      pairingRevision: 1, revision: 1, status: 'active', createdAt: now(),
    } });
    const instruction = '请让 Codex 在读书会项目里整理报名表，按日期汇总人数';
    await send(instruction);
    await expect.poll(async () => (await lease()).harnessReads?.length ?? 0, { timeout: 15000 }).toBeGreaterThan(0);
    const confirm = personal.getByRole('button', { name: '确认交办' });
    await expect(confirm).toBeVisible({ timeout: 12000 });
    await confirm.click();
    const card = page.getByTestId('assistant-delivery');
    await expect(card).toContainText('等待电脑');
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('02-delegated.png') });
    // The delegation exists on the Hub only and carries this desktop's approved trust. Nothing but the
    // Hub's lease worker starts it: the lease is recorded and the row leaves the parked state still runnable.
    const delegated = await hubDb.workRequest.findFirstOrThrow({ where: { briefJson: { contains: instruction }, sourceKind: 'personal' } });
    const dispatch = await hubDb.harnessDispatch.findFirstOrThrow({ where: { workRequestId: delegated.id } });
    expect(JSON.parse(dispatch.authorizationJson).desktopOwner).toMatchObject({ trustId: pending.id });
    expect(await db.workRequest.count()).toBe(0);
    expect(await db.harnessDispatch.count()).toBe(0);
    await expect.poll(async () => {
      const row = await hubDb.harnessDispatch.findUniqueOrThrow({ where: { id: dispatch.id } });
      return row.hubLeaseId !== null && ['pending_session', 'pending_send', 'sent'].includes(row.state);
    }, { timeout: 20000 }).toBe(true);
    expect(await db.workRequest.count()).toBe(0);
  } finally {
    await executor.dispose();
    await hub.dispose();
    await hubDb.$disconnect();
  }
});
