import assert from 'node:assert/strict';
import { join } from 'node:path';
import { authorizedPage, button, pair, scan } from './pairing-ui.mjs';

async function checkAction(page, name) {
  const action = button(page, name);
  await action.waitFor();
  assert.ok((await action.boundingBox()).height >= 44);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.MOBILE_WEB_SCREENSHOTS && page.context().browser()?.browserType().name() === 'chromium') {
    assert.equal(await page.locator('.mobile-code, .mobile-tasks').count(), 0);
    assert.equal(new URL(page.url()).hash, '');
    const kind = name === '重新读取' ? 'read-timeout' : 'saved-connection';
    await page.screenshot({ path: join(process.env.MOBILE_WEB_SCREENSHOTS, kind + '.png'), fullPage: true });
  }
  return action;
}

// Delay only the chosen open of the identity store. Return the actual
// IndexedDB handle after the timeout, without exporting the identity or keys.
async function delayOpen(page, position = 1) {
  await page.addInitScript(remaining => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args) {
      const request = open.apply(this, args);
      if (args[0] !== 'dovun-mobile-v1' || --remaining !== 0) return request;
      IDBFactory.prototype.open = open;
      const delayed = {};
      request.onsuccess = () => {
        window.finishIdentityOpen = () => {
          delayed.result = request.result;
          delayed.onsuccess();
        };
      };
      return delayed;
    };
  }, position);
}

async function checkUnavailable(phone, used) {
  const tab = await phone.context().newPage();
  tab.setDefaultTimeout(7500);
  let dials = 0;
  try {
    // Block only signaling in this tab. An online event must not silently
    // leave a failed invitation to start the stored device's connection.
    await tab.routeWebSocket('**/signal', async socket => {
      dials++;
      await socket.close({ code: 4001 });
    });
    await tab.goto(used).catch(() => { throw Error('Cannot open offline invitation'); });
    await tab.getByRole('heading', { name: '暂时无法连接电脑' }).waitFor();
    const action = await checkAction(tab, '使用原连接');
    assert.ok(dials > 0);
    const before = dials;
    await tab.evaluate(async () => {
      window.dispatchEvent(new Event('online'));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    assert.equal(dials, before);
    assert.ok(await action.isVisible());
    assert.equal(await tab.getByText('核对清单', { exact: true }).count(), 0);
    console.log('邀请连接失败后恢复网络不自动显示原清单或拨号');
  } finally { await tab.close(); }
}

export async function checkReopen({ launch, entry, phone, other }) {
  assert.equal(new URL(entry).hostname, '127.0.0.1');
  const title = '原授权下只补交一次';
  const row = page => page.getByRole('listitem').filter({ hasText: title });
  let used, device;
  async function expired(page) {
    await page.goto(used).catch(() => { throw Error('Cannot open consumed invitation'); });
    await page.getByRole('heading', { name: '二维码已失效' }).waitFor();
    assert.ok(page.url() === entry);
    assert.equal(await page.locator('.mobile-code').count(), 0);
    assert.equal(await page.getByText('核对清单', { exact: true }).count(), 0);
    assert.equal(await row(page).count(), 0);
  }
  await launch(async ({ desktop, state, owner }) => {
    used = await pair(desktop, phone, entry, '开启并显示二维码', 'write');
    device = (await state()).devices[0].id;
    await phone.getByRole('textbox', { name: '新任务标题' }).fill(title);
    await button(phone, '添加').click();
    await row(phone).getByText('仅存手机').waitFor();
    await phone.goto('about:blank');

    const tab = await phone.context().newPage();
    tab.setDefaultTimeout(7500);
    try {
      await tab.emulateMedia({ colorScheme: 'dark' });
      await delayOpen(tab);
      const dials = [];
      tab.on('websocket', socket => dials.push(new URL(socket.url()).pathname));
      await tab.goto(entry);
      await tab.getByRole('heading', { name: '读取授权超时' }).waitFor();
      const retry = await checkAction(tab, '重新读取');
      await tab.evaluate(() => window.finishIdentityOpen());
      await tab.getByText(/请勿清除站点数据/).first().waitFor();
      assert.equal(dials.length, 0);
      assert.equal(await row(tab).count(), 0);
      await retry.click();
      await row(tab).getByText('仅存手机').waitFor();
      assert.equal(dials.filter(path => path.endsWith('/signal')).length, 1);
      await authorizedPage(tab);
      console.log('身份读取超时不拨号，迟到结果无效，原页重试后待交任务仍在');
    } finally { await tab.close(); }
    await checkUnavailable(phone, used);
    await expired(other);
    assert.equal(await button(other, '使用原连接').count(), 0);
    await expired(phone);
    const reconnect = await checkAction(phone, '使用原连接');
    await reconnect.click();
    await row(phone).getByText('仅存手机').waitFor();
    const access = await state();
    assert.ok(!access.invite && access.devices.length === 1 && access.devices[0].id === device);
    assert.equal((await owner('GET', 'tasks?status=all')).some(task => task.title === title), false);
    console.log('旧码未创建新连接，只有保留身份的浏览器能主动恢复原授权');
    await phone.goto('about:blank');
    await button(desktop, '添加手机').click();
    const invite = await scan(desktop, entry);
    await phone.goto(invite).catch(() => { throw Error('Cannot open isolated invitation'); });
    await phone.locator('.mobile-code').waitFor();
    await button(desktop, '拒绝连接').click();
    await phone.getByRole('heading', { name: '电脑没有批准连接' }).waitFor();
    assert.equal(await row(phone).count(), 0);
    await button(phone, '使用原连接').click();
    await row(phone).getByText('仅存手机').waitFor();
    assert.equal((await state()).devices.length, 1);
    await phone.goto('about:blank');

    const stalled = await phone.context().newPage();
    stalled.setDefaultTimeout(10_000);
    try {
      // The probe succeeds. Only the save after explicit approval stalls.
      await delayOpen(stalled, 2);
      await pair(desktop, stalled, entry, '添加手机', 'blockedStorage');
      await stalled.evaluate(() => window.finishIdentityOpen());
      const devices = (await state()).devices;
      assert.equal(devices.length, 2);
      const unused = devices.find(item => item.id !== device);
      const region = desktop.getByRole('region', { name: new RegExp(unused.id.slice(0, 8)) });
      await button(region, '撤销授权').click();
      await button(desktop, '确认撤销').click();
      await region.waitFor({ state: 'detached' });
      await phone.goto(entry);
      await row(phone).getByText('仅存手机').waitFor();
      assert.ok((await state()).devices[0].id === device);
      console.log('拒绝替换和批准后保存超时都保留原身份，迟到写入不能覆盖');
    } finally { await stalled.close(); }
    await phone.goto('about:blank');
  }, 'writes');
  await launch(async ({ desktop, state, owner }) => {
    await expired(phone);
    await button(phone, '使用原连接').click();
    await row(phone).getByText('电脑已确认').waitFor();
    await phone.reload();
    await row(phone).getByText('电脑已确认').waitFor();
    assert.equal((await owner('GET', 'tasks?status=all')).filter(task => task.title === title).length, 1);
    assert.ok((await state()).devices[0].id === device);
    await expired(phone);
    const action = await checkAction(phone, '使用原连接');
    await button(desktop, '撤销授权').click();
    await button(desktop, '确认撤销').click();
    await button(desktop, '撤销授权').waitFor({ state: 'detached' });
    await action.click();
    await phone.getByRole('heading', { name: '暂时无法连接电脑' }).waitFor();
    assert.equal(await row(phone).count(), 0);
    assert.equal((await state()).devices.length, 0);
    console.log('电脑恢复后只补交一次，选择原连接前已撤销则无法读取');
  });
}
