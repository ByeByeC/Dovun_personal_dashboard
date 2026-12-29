import assert from 'node:assert/strict';

// Drop only the fixture's signaling sockets. The local desktop API, mobile
// static site and established WebRTC connections stay up throughout the test.
export async function checkRecovery({ launch, pair, entry, phone, other, button, interrupt, restore }) {
  await launch(async ({ desktop, state, owner }) => {
    await pair(desktop, phone, entry, '开启并显示二维码', true);
    await pair(desktop, other, entry, '添加手机', true);
    const [kept, removed] = (await state()).devices;
    assert.ok(kept.online && removed.online);
    const lost = desktop.getByRole('region', { name: new RegExp(removed.id.slice(0, 8)) });
    await button(lost, '撤销授权').click();
    await button(desktop, '确认撤销').click();
    await other.getByText('暂时无法连接电脑').waitFor();
    const retry = button(desktop, '重试连接');
    await button(desktop, '添加手机').click();
    const qr = desktop.getByRole('img', { name: '手机配对二维码' });
    await qr.waitFor();
    let dials = 0;
    phone.on('websocket', () => { dials++; });
    interrupt();
    await desktop.getByText(/正在恢复连接服务/).waitFor();
    assert.equal((await state()).registration, 'retrying');
    assert.equal(await retry.count(), 0);
    assert.equal(await qr.count(), 0);
    await button(desktop, '取消邀请').click();
    await desktop.getByText('已取消邀请，未授予新权限。').waitFor();
    assert.equal((await state()).invite, undefined);

    // Wait out real, bounded backoff (up to 63.75 s) without speeding up ICE.
    await retry.waitFor({ timeout: 75_000 });
    const down = await state();
    assert.equal(down.registration, 'interrupted');
    assert.ok(down.enabled && down.devices.length === 1 && down.devices[0].online);
    assert.equal(await button(desktop, '添加手机').count(), 0);
    const title = '连接服务中断时电脑仍可保存';
    await owner('POST', 'tasks', { title });
    await button(phone, '刷新').click();
    await phone.getByText(title, { exact: true }).waitFor();
    assert.equal(dials, 0);
    console.log('自动重试已停止，原直连和电脑本机保存均可用');

    const originalSize = desktop.viewportSize();
    await desktop.setViewportSize({ width: 390, height: 844 });
    await desktop.evaluate(() => {
      localStorage.setItem('dovun.language', 'en');
      localStorage.setItem('dovun.theme', 'dark');
    });
    await desktop.reload();
    const englishRetry = button(desktop, 'Retry connection');
    // Wait for layout and the settings entrance animation before measuring.
    await englishRetry.click({ trial: true });
    const layout = await englishRetry.evaluate(el => {
      const { height, left, right } = el.getBoundingClientRect();
      return { height, left, right, width: innerWidth, page: document.documentElement.scrollWidth,
        dark: document.documentElement.classList.contains('dark') };
    });
    assert.ok(layout.dark && layout.height >= 44 && layout.left >= 0 && layout.right <= layout.width &&
      layout.page <= layout.width, JSON.stringify(layout));
    await desktop.setViewportSize(originalSize);
    await desktop.evaluate(() => {
      localStorage.setItem('dovun.language', 'zh-CN');
      localStorage.setItem('dovun.theme', 'light');
    });
    await desktop.reload();
    await retry.waitFor();
    restore();
    await retry.click();
    await button(desktop, '添加手机').waitFor();
    assert.equal(await retry.count(), 0);
    assert.equal((await state()).invite, undefined);
    const next = '重试连接后原手机仍能收到新任务';
    await owner('POST', 'tasks', { title: next });
    await button(phone, '刷新').click();
    await phone.getByText(next, { exact: true }).waitFor();
    assert.equal(dials, 0);
    assert.ok((await state()).devices[0].online);

    await phone.reload();
    await button(phone, '刷新').waitFor();
    const fresh = '重新打开后从电脑读取';
    await owner('POST', 'tasks', { title: fresh });
    await button(phone, '刷新').click();
    await phone.getByText(fresh, { exact: true }).waitFor();
    assert.ok(dials > 0);
    await other.reload();
    await other.getByText('暂时无法连接电脑').waitFor();
    assert.equal(await other.getByText(fresh, { exact: true }).count(), 0);
    const result = await state();
    assert.ok(result.devices.length === 1 && result.devices[0].id === kept.id && result.devices[0].online);
    assert.equal(result.registration, undefined);
    assert.equal(result.invite, undefined);
    console.log('重试未断开原手机，刷新后无需扫码，已撤销设备仍无法访问');
  });
}
