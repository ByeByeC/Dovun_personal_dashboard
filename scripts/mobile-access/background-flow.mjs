import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

// Headless Chromium leaves every tab visible. Control only the visibility
// notification. Pairing, disconnect, authentication and data use the real services.
export async function visibility(page, hidden) {
  await page.evaluate(value => {
    if (value) {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    } else {
      delete document.hidden;
      delete document.visibilityState;
    }
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

export async function checkBackground({ launch, pair, entry, phone, button }) {
  const queued = '切换页面仍能补交一次';
  const row = page => page.getByRole('listitem').filter({ hasText: queued });
  await launch(async ({ desktop, owner, state }) => {
    await pair(desktop, phone, entry, '开启并显示二维码', true);
    const connecting = phone.getByRole('heading', { name: '正在连接电脑…', exact: true });
    const title = '电脑在手机后台时新增';
    const latest = phone.getByText(title, { exact: true });
    const identity = (await state()).devices[0].id;
    let dials = 0;
    phone.on('websocket', () => { dials++; });

    await visibility(phone, true);
    await button(desktop, '暂停全部').click();
    await connecting.waitFor();
    await owner('POST', 'tasks', { title });
    await button(desktop, '重新开启').click();
    await button(desktop, '暂停全部').waitFor();
    await wait(600);
    assert.equal(dials, 0);
    assert.equal((await state()).devices[0].online, false);
    await visibility(phone, false);
    await latest.waitFor({ timeout: 7000 });
    assert.equal(dials, 1, 'One foreground event must not redial twice');
    const resumed = (await state()).devices;
    assert.ok(resumed.length === 1 && resumed[0].online && resumed[0].id === identity);
    console.log('后台断线不拨号，回前台只连接一次，原授权读取电脑新任务');

    await visibility(phone, true);
    const device = desktop.getByRole('region', { name: new RegExp(identity.slice(0, 8)) });
    await button(device, '撤销授权').click();
    await button(desktop, '确认撤销').click();
    await connecting.waitFor();
    await wait(600);
    assert.equal(dials, 1);
    await visibility(phone, false);
    await phone.getByText('暂时无法连接电脑', { exact: true }).waitFor();
    assert.equal(await latest.count(), 0);
    assert.equal((await state()).devices.length, 0);
    const stopped = dials;
    await visibility(phone, true);
    await visibility(phone, false);
    await wait(600);
    assert.equal(dials, stopped);
    console.log('后台撤权后重新核验失败，原内容不可见，再次切回不重拨');

    // Open the same bookmark in a second tab of this browser. It shares one device,
    // so the old tab must stop without taking the channel back from the new tab.
    await pair(desktop, phone, entry, '添加手机', 'write');
    await phone.getByRole('textbox', { name: '新任务标题' }).fill(queued);
    await button(phone, '添加').click();
    await row(phone).getByText('仅存手机').waitFor();
    const next = await phone.context().newPage();
    next.setDefaultTimeout(7000);
    const before = dials;
    let nextDials = 0;
    next.on('websocket', () => { nextDials++; });
    await next.goto(entry);
    await next.getByText(title, { exact: true }).waitFor();
    await row(next).getByText('仅存手机').waitFor();
    await wait(1600);
    console.log('新标签打开后拨号次数', { original: dials - before, next: nextDials });
    assert.equal(dials, before, 'The old tab reclaimed the same device');
    assert.equal(nextDials, 1);
    await button(next, '刷新').click();
    await next.getByText(title, { exact: true }).waitFor();
    assert.equal((await state()).devices.filter(device => device.online).length, 1);
    await phone.getByRole('heading', { name: '已在另一个页面连接' }).waitFor();
    assert.equal(await latest.count(), 0);
    await phone.setViewportSize({ width: 320, height: 640 });
    assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok((await button(phone, '在此页面继续').boundingBox()).height >= 44);
    await button(phone, '在此页面继续').click();
    await latest.waitFor();
    await next.getByRole('heading', { name: '已在另一个页面连接' }).waitFor();
    await wait(700);
    assert.equal(nextDials, 1);
    assert.equal(dials, before + 1);
    assert.equal((await state()).devices.length, 1);
    console.log('同一浏览器切换到新标签，旧页不再重复重连，手动切回无需重扫');
    await row(phone).getByText('仅存手机').waitFor();
    assert.equal((await owner('GET', 'tasks?status=all')).some(task => task.title === queued), false);
    await next.close();
  }, 'writes');
  await launch(async ({ owner }) => {
    await phone.reload();
    await row(phone).getByText('电脑已确认').waitFor();
    await phone.reload();
    await row(phone).getByText('电脑已确认').waitFor();
    assert.equal((await owner('GET', 'tasks?status=all')).filter(task => task.title === queued).length, 1);
    console.log('切换前后的待交记录一致，恢复写入并重开两次后电脑仅一条');
  });
}
