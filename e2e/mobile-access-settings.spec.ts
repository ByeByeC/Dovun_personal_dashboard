import { randomBytes, randomUUID } from 'node:crypto';
import { test, expect, type Page } from './fixtures.js';
import { e2eDatabase, resetE2eDatabase } from './database.js';

// A synthetic QR must not enter a trace, video or screenshot either. Only this
// settings endpoint is stubbed. The desktop decides which lists and sessions
// are available, without asking the UI to discover or submit them.
test.use({ trace: 'off', screenshot: 'off', video: 'off' });
test.beforeEach(async () => { await resetE2eDatabase(); });
test.afterAll(async () => { await e2eDatabase.$disconnect(); });

const endpoint = '/api/v1/desktop/mobile-access';
const route = '/#/settings/mobile-access';
const token = () => randomBytes(32).toString('hex');
type Device = { id: string; fullAccess?: true; lists?: string[]; online: boolean; lastSeen: number };
type Invite = { url: string; expiresAt: number; code?: string; claimId?: string };

async function capture(page: Page, name: string) {
  if (!process.env.MOBILE_SETTINGS_SCREENSHOTS) return;
  // Only fixture numbers are shown in the confirmation state, never a QR.
  expect(await page.locator('svg[role="img"][aria-label="手机配对二维码"], svg[role="img"][aria-label="QR code for phone pairing"]').count()).toBe(0);
  await page.screenshot({
    path: process.env.MOBILE_SETTINGS_SCREENSHOTS + '/' + test.info().project.name + '-' + name + '.png',
    scale: 'css', animations: 'disabled',
  });
}

async function desktop(page: Page, mode = 'local', lifetime = 120_000,
  entry: { entryUrl?: string; pairingPaused?: boolean; workspaceMode?: boolean; registration?: 'connecting' } = {}) {
  await page.addInitScript(() => localStorage.setItem('dovun-desktop-shell', '1'));
  let enabled = false, invite: Invite | undefined;
  let devices: Device[] = [];
  const actions: string[] = [];
  const leaked: string[] = [];
  const sessionRequests: string[] = [];
  const secret = token();
  const suffix = entry.workspaceMode ? '.' + token() : '';
  page.on('console', msg => { if (msg.text().includes(secret)) leaked.push('console'); });
  page.on('request', req => {
    if (req.url().includes(endpoint + '/sessions')) sessionRequests.push(req.method());
    if ([req.url(), req.postData() || '', JSON.stringify(req.headers())].some(item => item.includes(secret))) leaked.push('request');
  });
  await page.route('**' + endpoint, async intercepted => {
    const req = intercepted.request();
    if (req.method() === 'POST') {
      const action = req.postDataJSON();
      actions.push(action.op);
      switch (action.op) {
        case 'enable': enabled = true; break;
        case 'pause': enabled = false; invite = undefined; break;
        case 'invite': invite = { url: (entry.entryUrl ?? 'https://example.invalid/mobile.html') + '#invite=' + secret + suffix, expiresAt: Date.now() + lifetime }; break;
        case 'approveFull':
          expect(invite?.claimId).toBeTruthy();
          expect(action).toEqual({ op: 'approveFull', claimId: invite!.claimId });
          devices.push({ id: token(), fullAccess: true, online: true, lastSeen: Date.now() });
          invite = undefined;
          break;
        case 'reject': expect(action).toEqual({ op: 'reject', claimId: invite?.claimId }); invite = undefined; break;
        case 'cancel': invite = undefined; break;
        case 'upgrade':
          expect(action).toEqual({ op: 'upgrade', id: action.id });
          devices.find(device => device.id === action.id)!.fullAccess = true;
          break;
        case 'revoke': devices = devices.filter(device => device.id !== action.id); break;
        default: throw Error('unknown phone action');
      }
    }
    if (invite && invite.expiresAt <= Date.now()) invite = undefined;
    await intercepted.fulfill({ json: { data: { mode, enabled, devices, invite, ...entry }, error: null } });
  });
  return {
    actions, devices: () => devices,
    addOldPhone() {
      enabled = true;
      const phone: Device = { id: token(), lists: ['inbox'], online: false, lastSeen: Date.now() };
      devices.push(phone);
      return phone;
    },
    claim(code: string) { invite = { url: '', expiresAt: invite!.expiresAt, claimId: randomUUID(), code }; },
    async checkPrivacy() {
      const found = await page.evaluate(value => [
        location.href, document.body.innerHTML, JSON.stringify(history.state),
        JSON.stringify(localStorage), JSON.stringify(sessionStorage),
      ].some(item => item?.includes(value)), secret);
      expect(found).toBe(false);
      expect(leaked).toEqual([]);
      expect(sessionRequests).toEqual([]);
    },
  };
}

test('网页没有桌面开关，私有服务器和无效配置不能创建邀请', async ({ page }) => {
  await page.goto('/#/settings');
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await expect(page.getByRole('button', { name: /连接手机/ })).toHaveCount(0);
  await page.goto(route);
  await expect(page.getByText(/请在电脑上的 Dovun/)).toBeVisible();
  for (const [mode, hint] of [['hub', '原来的私有网页'], ['unavailable', '这台电脑的连接信息无法使用']]) {
    const state = await desktop(page, mode);
    await page.reload();
    await expect(page.getByTestId('settings-category')).toContainText(hint);
    if (mode === 'hub') await expect(page.getByTestId('settings-category')).toContainText(/设置.*数据.*同步冲突.*解除绑定/);
    await expect(page.getByRole('button', { name: /开启|二维码/ })).toHaveCount(0);
    expect(state.actions).toEqual([]);
  }
});

const entryUrl = 'https://example.invalid/phone/mobile.html';

test('新电脑首次连接只需一次操作，服务确认后才显示可扫的码', async ({ page }) => {
  const entry = { entryUrl: 'https://wwa.cby.red/', workspaceMode: true, registration: 'connecting' as 'connecting' | undefined };
  const state = await desktop(page, 'local', 120_000, entry);
  await page.goto(route);
  const panel = page.getByTestId('settings-category');
  await expect(panel).toContainText('优先直连');
  expect(state.actions).toEqual([]);
  await panel.getByRole('button', { name: '开启并显示二维码' }).click();
  await expect(panel.getByRole('status')).toContainText('准备好后会显示二维码');
  const qr = panel.getByRole('img', { name: '手机配对二维码' });
  await expect(qr).toHaveCount(0);
  entry.registration = undefined;
  await expect(qr).toBeInViewport({ ratio: 1 });
  expect(state.actions).toEqual(['enable', 'invite']);
  await state.checkPrivacy();
});

test('手机固定地址与一次性邀请分离，收藏提示在配对及重开后保留', async ({ page }, info) => {
  if (info.project.name === 'mobile') {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem('dovun.theme', 'dark'));
  }
  const state = await desktop(page, 'local', 120_000, { entryUrl });
  await page.goto(route);
  const panel = page.getByTestId('settings-category');
  const bookmark = panel.getByText(entryUrl, { exact: true });
  await expect(bookmark).toBeVisible();
  await expect(panel).toContainText(/扫码一次.*电脑.*确认/);
  await expect(panel).toContainText(/中继.*网络地址.*本地副本/);
  await expect(panel).toContainText(/收藏.*电脑在线.*同一浏览器.*自动重连/);
  await expect(panel.locator('a[href*="example.invalid"]')).toHaveCount(0);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await capture(page, 'bookmark-off');
  await panel.getByRole('button', { name: '开启并显示二维码' }).click();
  await expect(panel.getByRole('img', { name: '手机配对二维码' })).toBeInViewport({ ratio: 1 });
  await state.checkPrivacy();
  state.claim('123456');
  const claim = panel.getByRole('region', { name: '确认手机连接' });
  await expect(claim).toContainText('123456');
  await expect(claim.getByRole('checkbox')).toHaveCount(0);
  await expect(claim).toContainText(/现有和新增清单.*任务.*问答.*Harness.*发送.*停止.*审批/);
  await expect(claim).toContainText(/重连.*新清单和会话.*模型费用.*文档不会自动共享/);
  await expect(panel.getByRole('img', { name: '手机配对二维码' })).toHaveCount(0);
  const confirm = claim.getByRole('button', { name: '确认连接' });
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await expect(confirm).not.toBeFocused();
  expect(await confirm.evaluate(button => button.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  await capture(page, 'confirm');
  expect(state.actions).toEqual(['enable', 'invite']);
  await confirm.click();
  await expect(claim).toHaveCount(0);
  await expect(bookmark).toBeVisible();
  await capture(page, 'connected');
  await page.reload();
  await expect(bookmark).toBeVisible();
  await expect(panel.getByRole('img', { name: '手机配对二维码' })).toHaveCount(0);
  await state.checkPrivacy();
});

test('英文入口说明同一浏览器自动重连和完整权限，拒绝不授权', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('dovun.language', 'en'));
  const entry = { entryUrl: 'https://example.invalid/mobile.html' };
  const state = await desktop(page, 'local', 120_000, entry);
  await page.goto(route);
  const panel = page.getByTestId('settings-category');
  await expect(panel).toContainText(/Scan once.*confirm/i);
  await expect(panel).toContainText(/Bookmark.*same browser.*reconnect/i);
  await expect(panel.getByText(entry.entryUrl, { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Turn on and show QR code' }).click();
  await expect(panel.getByRole('img', { name: 'QR code for phone pairing' })).toBeInViewport({ ratio: 1 });
  state.claim('345678');
  const claim = panel.getByRole('region', { name: 'Confirm phone connection' });
  await expect(claim).toContainText('345678');
  await expect(claim).toContainText(/all current and future lists.*questions.*Harness.*send.*stop.*approv/i);
  await expect(claim.getByRole('checkbox')).toHaveCount(0);
  await expect(claim.getByRole('button', { name: 'Confirm connection' })).toBeInViewport({ ratio: 1 });
  expect(await claim.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await capture(page, 'confirm-en');
  await claim.getByRole('button', { name: 'Decline connection' }).click();
  await expect(claim).toHaveCount(0);
  expect(state.actions).toEqual(['enable', 'invite', 'reject']);
  expect(state.devices()).toHaveLength(0);
  await state.checkPrivacy();
});

test('不展示邀请、凭据或非手机页地址，本机测试二维码仍提示限制', async ({ page }) => {
  const entry = { entryUrl: '' };
  const state = await desktop(page, 'local', 120_000, entry);
  const panel = page.getByTestId('settings-category');
  for (const unsafe of [
    'https://example.invalid/wrong.html', 'https://test@example.invalid/mobile.html',
    entryUrl + '?secret=test', entryUrl + '#invite=' + token(), entryUrl + '?', entryUrl + '#',
    'https://example.invalid/%23invite%3Dtest/mobile.html', 'http://127.0.0.1:4090/mobile.html',
  ]) {
    entry.entryUrl = unsafe;
    if (page.url() === 'about:blank') await page.goto(route);
    else await page.reload();
    await expect(panel.getByRole('button', { name: '开启并显示二维码' })).toBeVisible();
    await expect(panel).not.toContainText(/手机固定地址|收藏此地址|example\.invalid|127\.0\.0\.1/);
  }
  await panel.getByRole('button', { name: '开启并显示二维码' }).click();
  await expect(panel.getByText(/仅供本机浏览器测试/)).toBeVisible();
  await panel.getByRole('button', { name: '取消邀请' }).click();
  await state.checkPrivacy();
});

test('空工作区主动开启，拒绝或离开时取消，过期后不再显示二维码', async ({ page }, info) => {
  const state = await desktop(page, 'local', 3500);
  if (info.project.name === 'mobile') {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem('dovun.theme', 'dark'));
  }
  await page.goto('/#/settings');
  const settingsEntry = page.getByRole('navigation', { name: '设置分类' }).or(page.getByTestId('settings-category-list'));
  await settingsEntry.getByRole('button', { name: /连接手机/ }).click();
  const qr = page.getByRole('img', { name: '手机配对二维码' });
  await expect(page.getByRole('button', { name: '开启并显示二维码' })).toBeVisible();
  await expect(qr).toHaveCount(0);
  await capture(page, 'off');
  await page.getByRole('button', { name: '开启并显示二维码' }).click();
  await expect(qr).toBeVisible();
  await expect(qr).toBeInViewport({ ratio: 1 });
  expect(state.actions).toEqual(['enable', 'invite']);
  await state.checkPrivacy();
  state.claim('021534');
  await page.getByRole('button', { name: '拒绝连接' }).click();
  await expect(page.getByText(/已拒绝这次连接/)).toBeVisible();
  expect(state.devices()).toHaveLength(0);
  await page.getByRole('button', { name: '添加手机' }).click();
  await expect(qr).toBeVisible();
  await expect(qr).toHaveCount(0);
  await expect(page.getByText(/二维码已失效/)).toBeVisible();
  await page.getByRole('button', { name: '添加手机' }).click();
  await page.getByRole('button', { name: '取消邀请' }).click();
  await expect(page.getByText(/已取消邀请/)).toBeVisible();
  await page.getByRole('button', { name: '添加手机' }).click();
  await expect(qr).toBeVisible();
  await page.goto('/#/settings/ui');
  await expect.poll(() => state.actions.filter(op => op === 'cancel')).toHaveLength(2);
  await state.checkPrivacy();
});

test('核对数字后一次确认，不逐项授权，能单独撤销及暂停全部', async ({ page }) => {
  const state = await desktop(page);
  await page.goto(route);
  await page.getByRole('button', { name: '开启并显示二维码' }).click();
  for (const code of ['123456', '867530']) {
    if (state.devices().length) await page.getByRole('button', { name: '添加手机' }).click();
    await expect(page.getByRole('img', { name: '手机配对二维码' })).toBeVisible();
    state.claim(code);
    const claim = page.getByRole('region', { name: '确认手机连接' });
    await expect(claim).toContainText(code);
    await expect(claim.getByRole('checkbox')).toHaveCount(0);
    await expect(claim.getByRole('button')).toHaveCount(2);
    await expect(claim).toContainText(/数字一致/);
    const approve = claim.getByRole('button', { name: '确认连接' });
    await expect(approve).toBeEnabled();
    await approve.focus();
    await page.keyboard.press('Enter');
    await expect(claim).toHaveCount(0);
  }
  const [first, second] = state.devices();
  expect([first.fullAccess, second.fullAccess]).toEqual([true, true]);
  expect(state.actions).toEqual(['enable', 'invite', 'approveFull', 'invite', 'approveFull']);
  await page.getByRole('button', { name: '暂停全部' }).click();
  await expect(page.getByRole('button', { name: '重新开启' })).toBeVisible();
  const device = page.getByRole('region', { name: new RegExp(first.id.slice(0, 8)) });
  await expect(device).toContainText('完整访问');
  await expect(device.getByRole('checkbox')).toHaveCount(0);
  await expect(device.getByRole('button', { name: '开启完整访问' })).toHaveCount(0);
  await device.getByRole('button', { name: '撤销授权' }).click();
  await page.getByRole('button', { name: '取消', exact: true }).click();
  expect(state.devices()).toHaveLength(2);
  await device.getByRole('button', { name: '撤销授权' }).click();
  await page.getByRole('button', { name: '确认撤销' }).click();
  await expect(page.getByText(/已撤销这台手机的授权/)).toBeVisible();
  await expect(device).toHaveCount(0);
  expect(state.devices()).toEqual([second]);
  expect(state.actions.slice(-2)).toEqual(['pause', 'revoke']);
  await page.getByRole('button', { name: '重新开启' }).click();
  await expect(page.getByRole('button', { name: '暂停全部' })).toBeVisible();
  await expect(page.getByRole('img', { name: '手机配对二维码' })).toHaveCount(0);
  expect(state.devices()).toEqual([second]);
  await state.checkPrivacy();
});

test('受限的旧手机不自动扩权，点一次只升级所选设备', async ({ page }) => {
  const state = await desktop(page);
  const first = state.addOldPhone();
  const second = state.addOldPhone();
  await page.goto(route);
  const panel = page.getByTestId('settings-category');
  const phone = (device: Device) => panel.getByRole('region', { name: '手机 ' + device.id.slice(0, 8) });
  await expect(phone(first)).toContainText('受限访问');
  await expect(phone(second)).toContainText('受限访问');
  await expect(panel).toContainText(/现有和新增清单.*任务.*问答.*Harness/);
  await expect(panel.getByRole('checkbox')).toHaveCount(0);
  expect(state.actions).toEqual([]);
  await capture(page, 'upgrade');
  await phone(first).getByRole('button', { name: '开启完整访问' }).click();
  await expect(phone(first)).toContainText('完整访问');
  await expect(phone(first).getByRole('button', { name: '开启完整访问' })).toHaveCount(0);
  await expect(phone(second)).toContainText('受限访问');
  await expect(phone(second).getByRole('button', { name: '开启完整访问' })).toBeEnabled();
  expect(state.actions).toEqual(['upgrade']);
  expect(first.fullAccess).toBe(true);
  expect(second.fullAccess).toBeUndefined();
  await page.reload();
  await expect(phone(first)).toContainText('完整访问');
  await expect(phone(second)).toContainText('受限访问');
  await expect(panel.getByRole('img', { name: '手机配对二维码' })).toHaveCount(0);
  await state.checkPrivacy();
});

test('配对暂停时不能升级旧授权或批准待处理申请，仍可拒绝和撤销', async ({ page }) => {
  const entry = { pairingPaused: false };
  const state = await desktop(page, 'local', 120_000, entry);
  const old = state.addOldPhone();
  await page.goto(route);
  await page.getByRole('button', { name: '添加手机' }).click();
  await expect(page.getByRole('img', { name: '手机配对二维码' })).toBeVisible();
  entry.pairingPaused = true;
  state.claim('004321');
  const claim = page.getByRole('region', { name: '确认手机连接' });
  await expect(claim).toContainText('004321');
  await expect(claim.getByRole('button', { name: '确认连接' })).toBeDisabled();
  await claim.getByRole('button', { name: '拒绝连接' }).click();
  await expect(claim).toHaveCount(0);
  await expect(page.getByRole('button', { name: '添加手机' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '开启完整访问' })).toHaveCount(0);
  await page.getByRole('button', { name: '撤销授权' }).click();
  await page.getByRole('button', { name: '确认撤销' }).click();
  await expect(page.getByText(/已撤销这台手机的授权/)).toBeVisible();
  expect(state.actions).toEqual(['invite', 'reject', 'revoke']);
  expect(old.fullAccess).toBeUndefined();
  expect(state.devices()).toHaveLength(0);
  await state.checkPrivacy();
});
