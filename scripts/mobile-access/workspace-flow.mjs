// Never use a personal browser or desktop. Even public tests create tasks
// exclusively in the disposable Mac fixture; its owner token stays local.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from '@playwright/test';
import { button, scan } from './pairing-ui.mjs';
import { checkTaskReceipts } from './task-receipts.mjs';
import { listTimestamp, trafficTrial, waitForSnapshot } from './traffic-flow.mjs';

function saved(file, title) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2500');
    return db.prepare('SELECT id, status FROM tasks WHERE title=?').all(title);
  } finally { db.close(); }
}
const input = page => page.getByRole('textbox', { name: '收集任务名称', exact: true });
const title = '同一网页从手机添加到电脑';
const edited = '手机在原详情页修改了名称';
const original = '仅存在于原来的私有工作区';
const queued = '从首页断网记录后只补交一次';

export async function workspaceFlow({ launch, env, site, phone, reopen, useWebKit }) {
  const entry = new URL('/', site.entry).href;
  const file = env.DATABASE_URL.slice(5);
  assert.ok(env.HOME !== process.env.HOME && file.startsWith(env.HOME + '/'));
  assert.ok(site.live ? !site.hub && entry === 'https://wwa.cby.red/' : site.hub);
  const old = process.argv.includes('--previous-device');
  const pipeFirst = process.argv.includes('--pipe-first');
  const trial = site.meter ? trafficTrial(env, site, pipeFirst) : undefined;
  const offline = !!site.hub && !useWebKit && !old && !trial;
  let firstRead;
  function checkCopy(page, completed) {
    const expected = [
      { id: saved(file, title)[0].id, title, completed },
      { id: editedId, title: edited, completed: false },
    ];
    const count = completed && offline ? 5 : 4;
    return waitForSnapshot(() => page.evaluate(listTimestamp, { count, expected }), 0, 10_000);
  }
  let stage = 'start';
  let checking = false, escaped = 0;
  let id, editedId;
  const pages = [];
  function track(page) {
    pages.push(page);
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (checking && path.startsWith('/api/')) {
        escaped++;
        console.error('Unexpected request', stage, request.method(), request.resourceType(), path.split('/').slice(1,5).map(p => /^[a-z-]{1,21}$|^v1$/.test(p) ? p : '_').join('/'));
      }
    });
    page.on('pageerror', error => console.error('browser exception', error.name));
  }
  async function viaRelay(page) {
    await page.addInitScript(() => Object.defineProperty(window, 'RTCPeerConnection', { value: undefined }));
  }
  async function checkWorkspace(page) {
    await page.waitForFunction(() => !document.body.hasAttribute('data-workspace-locked') && !location.hash.includes('invite'));
    await page.evaluate(() => { location.hash = '#/inbox'; });
    await input(page).waitFor();
    await page.getByRole('heading', { name: '收集箱', exact: true }).waitFor();
    assert.equal(await page.getByText(original, { exact: true }).count(), 0);
    assert.equal(await page.getByLabel('访问密钥', { exact: true }).count(), 0);
    assert.equal(await page.locator('.mobile-code').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
  }
  try {
    track(phone);
    if (site.hub && !trial) {
      stage = 'old private login';
      await phone.goto(entry + '#/inbox');
      await phone.getByText('使用私有服务器登录', { exact: true }).click();
      await phone.getByLabel('访问密钥', { exact: true }).fill(site.hub.key);
      await button(phone, '进入工作室').click();
      await input(phone).fill(original);
      await input(phone).press('Enter');
      await expect.poll(() => saved(site.hub.file, original).length, { timeout: 15000 }).toBe(1);
      await phone.getByTestId('task-row-' + saved(site.hub.file, original)[0].id).waitFor();
    }
    await launch(async ({ desktop, state, owner }) => {
      stage = 'Mac QR';
      assert.equal((await state()).entryUrl === entry, true);
      if (site.automatic) {
        assert.ok(!existsSync(join(env.HOME, '.config/dovun/mobile-endpoint.json')));
        assert.ok(!existsSync(join(env.DOVUN_DATA_DIR, 'mobile-access/trust.json')));
      }
      if (pipeFirst) await viaRelay(phone);
      await button(desktop, '开启并显示二维码').click();
      const qr = await scan(desktop, entry);
      assert.equal(new URL(qr).hash.includes('.'), !!site.automatic);
      stage = 'scan';
      // Test an existing tab as well as the ordinary cold scan. In particular
      // the private router must never process the invitation as a page view.
      if (site.hub && old) await phone.goto('about:blank');
      if (site.hub && !trial && !old) {
        // The open private tab polls identity and then pulls changes every
        // five seconds. Finish that cycle before starting navigation. Any
        // Hub request from here through the paired session is still a failure.
        stage = 'finish private sync before scan';
        const pull = await phone.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/sync/pull');
        assert.ok(pull.ok() && !await pull.finished());
        stage = 'scan';
      }
      checking = true;
      await phone.goto(qr).catch(() => { throw Error('navigation'); });
      const digits = await phone.locator('.mobile-code').innerText();
      assert.ok(/^\d{6}$/.test(digits) && phone.url() === entry);
      const claim = desktop.getByRole('region', { name: '确认手机连接' });
      await claim.getByText(digits, { exact: true }).waitFor();
      assert.equal(await claim.locator('input, select, [role=checkbox], [role=switch]').count(), 0);
      stage = 'consent';
      if (old) {
        await owner('POST', 'v1/desktop/mobile-access', { op: 'approveFull', claimId: (await state()).invite.claimId });
        await phone.getByRole('heading', { name: '在电脑上升级连接' }).waitFor();
        assert.ok(!(await state()).devices[0].workspaceAccess);
        await button(desktop, '开启完整工作区').click();
      } else {
        await claim.getByText('完整工作区', { exact: true }).waitFor();
        await button(claim, '确认连接').click();
      }
      stage = 'open original App';
      await checkWorkspace(phone);
      const access = await state();
      assert.ok(access.devices.length === 1 && access.devices[0].workspaceAccess && access.devices[0].online);
      id = access.devices[0].id;
      await trial?.record('pair', phone);
      if (site.hub && !trial) {
        stage = 'initial offline snapshot before online edits';
        firstRead = await waitForSnapshot(() => phone.evaluate(listTimestamp, { count: 2 }), 0);
      }
      stage = 'original inbox add';
      await input(phone).fill(title);
      await input(phone).press('Enter');
      await expect.poll(() => saved(file, title).length, { timeout: 18000 }).toBe(1);
      await phone.getByTestId('task-row-' + saved(file, title)[0].id).waitFor();
      stage = 'Mac update via workspace events';
      const other = await owner('POST', 'tasks', { title: '来自电脑的另一条任务' });
      const row = phone.getByTestId('task-row-' + other.id);
      await row.waitFor({ timeout: 20000 });
      stage = 'original task detail editor';
      await row.getByRole('button', { name: other.title, exact: true }).click();
      const editor = phone.getByRole('textbox', { name: '任务标题', exact: true });
      editedId = other.id;
      await editor.fill(edited);
      await editor.blur();
      await expect.poll(() => saved(file, edited)[0]?.id, { timeout: 20000 }).toBe(other.id);
      assert.equal(saved(file, original).length, 0);
      if (site.hub) {
        assert.equal(saved(site.hub.file, title).length, 0);
        assert.equal(saved(site.hub.file, edited).length, 0);
      }
      assert.equal(escaped, 0);
      await trial?.record('edit', phone);
      if (firstRead) {
        stage = 'confirmed add and rename in same offline snapshot';
        assert.equal(await checkCopy(phone, false), firstRead);
      }
      if (useWebKit) await phone.close(); else await phone.context().close();
    });
    await trial?.beforeReopen();
    stage = 'reopen home after desktop restart';
    const next = useWebKit ? await phone.context().newPage() : await reopen();
    track(next);
    if (!trial || pipeFirst) await viaRelay(next);
    if (offline) {
      stage = 'offline root after browser and Mac exit';
      await site.offline(true);
      await next.goto(entry);
      await button(next, '查看离线任务').click();
      for (const text of [title, edited]) {
        const cached = next.getByRole('listitem').filter({ hasText: text });
        await cached.getByText('电脑已确认', { exact: true }).waitFor();
      }
      assert.equal(await next.getByText(original, { exact: true }).count(), 0);
      await next.getByRole('textbox', { name: '新任务标题' }).fill(queued);
      await button(next, '添加').click();
      const pending = next.getByRole('listitem').filter({ hasText: queued });
      await pending.getByText('仅存手机', { exact: true }).waitFor();
      await button(pending, '完成「' + queued + '」').click();
      await pending.getByLabel('已完成', { exact: true }).waitFor();
      stage = 'still offline after root reload';
      await next.reload();
      await button(next, '查看离线任务').click();
      await pending.getByText('仅存手机', { exact: true }).waitFor();
      await pending.getByLabel('已完成', { exact: true }).waitFor();
      await next.getByText(/^2 项改动还没有确认/).waitFor();
      checkTaskReceipts(file, queued, false);
      await site.offline(false);
      stage = 'reconnect and submit after restarting the Mac';
    }
    await launch(async ({ owner, state }) => {
      await next.goto(entry);
      await checkWorkspace(next);
      const row = next.getByTestId('task-row-' + saved(file, title)[0].id);
      await row.waitFor();
      await next.getByTestId('task-row-' + editedId).getByRole('button', { name: edited, exact: true }).waitFor();
      if (offline) {
        await expect.poll(() => saved(file, queued).map(task => task.status)).toEqual(['done']);
        checkTaskReceipts(file, queued, true);
        assert.equal(saved(site.hub.file, queued).length, 0);
      }
      assert.equal((await state()).devices[0].id === id, true);
      await trial?.record('reopen', next);
      stage = 'original task completion';
      await row.getByRole('checkbox', { name: '完成任务：' + title, exact: true }).click();
      await expect.poll(() => saved(file, title)[0]?.status, { timeout: 15000 }).toBe('done');
      assert.equal(escaped, 0);
      await trial?.record('complete', next);
      if (firstRead) {
        stage = 'confirmed completion cached without refreshing the list';
        assert.equal(await checkCopy(next, true), firstRead);
        console.log('PASS offline copy contains the confirmed add, rename and completion without extending list expiry');
      }
      if (site.hub && !trial) {
        stage = 'original private session and task';
        checking = false;
        await next.goto(entry + '?workspace=private#/inbox');
        await next.getByTestId('task-row-' + saved(site.hub.file, original)[0].id).waitFor();
        assert.equal(saved(site.hub.file, title).length, 0);
        await next.goto('about:blank');
        checking = true;
        await next.goto(entry);
        await checkWorkspace(next);
        if (offline) {
          checkTaskReceipts(file, queued, true);
          assert.equal(saved(site.hub.file, queued).length, 0);
          console.log('PASS offline capture on the root page, reconnect, exactly one Mac task after second reopen');
        }
      }
      stage = 'revoke device';
      await owner('POST', 'v1/desktop/mobile-access', { op: 'revoke', id });
      await next.getByRole('heading', { name: '需要重新配对' }).waitFor();
      assert.equal(await input(next).isVisible(), false);
      assert.equal(escaped, 0);
      assert.equal((await state()).devices.length, 0);
      if (trial) {
        assert.deepEqual(saved(file, title).map(task => task.status), ['done']);
        assert.deepEqual(saved(file, edited).map(task => task.id), [editedId]);
        assert.equal(saved(site.hub.file, title).length + saved(site.hub.file, edited).length, 0);
      }
    });
    if (site.automatic && !site.live) {
      assert.equal(site.usage().bytes, 0);
      assert.ok(site.publicUsage().bytes > 0);
      assert.ok(!existsSync(join(env.HOME, '.config/dovun/mobile-endpoint.json')));
    }
    trial?.finish(title);
    console.log('PASS', site.live ? 'public' : 'isolated', old ? 'upgrade' : 'QR',
      'original App, write to Mac, restart, root reopen,',
      trial && !pipeFirst ? 'direct completion,' : 'relay completion,', 'no Hub request, revocation');
  } catch (error) {
    const page = pages.findLast(p => !p.isClosed());
    const ui = await page?.evaluate(() => ({
      locked: document.body.hasAttribute('data-workspace-locked'),
      fields: document.querySelectorAll('input').length,
      state: ['连接电脑', '升级连接', '配对', '重新连接', '暂时连不上', '打开工作区', '错误', '收集箱', '今天', '确认连接', '访问密钥'].filter(t => document.body.innerText.includes(t)),
    })).catch(() => ({}));
    console.error('Workspace check failed', stage, error.name, 'unexpected Hub requests', escaped, ui);
    throw Error('Paired workspace verification failed');
  }
}
