// Shared by source-level tests and the detached candidate runtime.
import assert from 'node:assert/strict';
import sharp from 'sharp';
import jsQR from 'jsqr';

export const button = (page, name) => page.getByRole('button', { name, exact: true });
export async function scan(desktop, entry) {
  const qr = desktop.getByRole('img', { name: '手机配对二维码' });
  await qr.waitFor();
  // Never put the QR, the decoded URL or a screenshot in a trace, log or file.
  return decodePairingImage(await qr.screenshot(), entry);
}

export async function decodePairingImage(bytes, entry) {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const result = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  assert.ok(result && result.data.startsWith(entry + '#invite=') && /#invite=[a-f0-9]{64}(?:\.[a-f0-9]{64})?$/.test(result.data), 'QR scan failed');
  return result.data;
}

export async function authorizedPage(page) {
  await page.getByText('核对清单', { exact: true }).waitFor();
  await page.getByText('已核对', { exact: true }).waitFor();
  assert.equal(await page.locator('body').innerText().then(s => /交接文档|保留这条备注/.test(s)), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
}

export function fullGrant(device, lists = ['inbox'], sessions = []) {
  assert.equal(device.fullAccess, true);
  for (const key of ['lists', 'writeLists', 'questionLists']) {
    assert.deepEqual([...device[key]].sort(), [...lists].sort());
  }
  assert.deepEqual(device.sessions.map(s => s.id).sort(), sessions.map(s => s.id).sort());
  assert.ok(device.sessions.every(s => s.send === true && s.stop === true && s.approve === true));
}

const accessPath = 'v1/desktop/mobile-access';

// Only for regression tests of previously paired browsers. Use the old
// owner API against a real, verified claim. Never reintroduce UI switches.
export function limitedPair(owner, permissions = {}) {
  return async code => {
    const scope = { lists: ['inbox'], writeLists: [], questionLists: [], sessions: [], ...permissions };
    const { invite, devices } = await owner('GET', accessPath);
    assert.ok(invite?.claimId && invite.code === code);
    const result = await owner('POST', accessPath, { op: 'approve', claimId: invite.claimId, ...scope });
    const added = result.devices.filter(item => !devices.some(old => item.id === old.id));
    assert.ok(!result.invite && added.length === 1 && !added[0].fullAccess);
    for (const key of Object.keys(scope)) assert.deepEqual(added[0][key], scope[key]);
  };
}

// Capture just the owner action in memory, never print a claim or device id.
async function consent(page, target, op, id) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/' + accessPath && r.request().method() === 'POST'),
    target.click(),
  ]);
  assert.ok(response.ok());
  const sent = response.request().postDataJSON();
  assert.equal(sent.op, op);
  assert.deepEqual(Object.keys(sent).sort(), [id ? 'id' : 'claimId', 'op']);
  assert.ok(id ? sent.id === id : !!sent.claimId);
  const { data } = await response.json();
  assert.ok(data && !data.invite);
  return data;
}

export async function upgradePhone(desktop, device) {
  const region = desktop.getByRole('region', { name: '手机 ' + device.id.slice(0, 8), exact: true });
  const upgrade = button(region, '开启完整访问');
  const result = await consent(desktop, upgrade, 'upgrade', device.id);
  assert.ok(result.devices.find(item => item.id === device.id)?.fullAccess === true);
  await upgrade.waitFor({ state: 'detached' });
}

export async function pair(desktop, phone, entry, invite, allow, firstTask) {
  await button(desktop, invite).click();
  const url = await scan(desktop, entry);
  await phone.goto(url).catch(() => { throw Error('Cannot open isolated web entry'); });
  await phone.locator('.mobile-code').waitFor();
  const code = await phone.locator('.mobile-code').innerText();
  assert.ok(/^\d{6}$/.test(code));
  assert.equal(phone.url() === entry, true);
  assert.equal(await phone.getByText(firstTask ?? '核对清单', { exact: true }).count(), 0);
  const claim = desktop.getByRole('region', { name: '确认手机连接' });
  await claim.waitFor();
  assert.ok((await claim.innerText()).includes(code), 'The confirmation numbers must match');
  if (allow === 'historical-read' || allow === 'historical-write') {
    // Only package-upgrade can select this path for a pinned historical build.
    await claim.getByRole('checkbox', { name: '收集箱' }).check();
    await claim.getByRole('checkbox', { name: /数字一致/ }).check();
    if (allow === 'historical-write') {
      await claim.getByRole('group', { name: /允许新增和完成/ }).getByRole('checkbox', { name: '收集箱' }).check();
    }
    await button(claim, allow === 'historical-write' ? '按所选权限连接' : '允许只读访问').click();
  } else {
    assert.ok((await claim.locator('p[dir=ltr]').innerText()).trim() === code);
    await claim.getByRole('heading', { name: '完整访问', exact: true }).waitFor();
    assert.equal(await claim.locator('input, select, [role=checkbox], [role=switch]').count(), 0);
    assert.equal(await claim.getByRole('button').count(), 2);
    const confirm = button(claim, '确认连接'), decline = button(claim, '拒绝连接');
    await Promise.all([confirm.waitFor(), decline.waitFor()]);
    if (allow === false) {
      await consent(desktop, decline, 'reject');
      await phone.getByText('电脑没有批准连接').waitFor();
      await phone.goto(url).catch(() => { throw Error('Cannot check consumed invitation'); });
      await phone.getByText('二维码已失效').waitFor();
      return;
    }
    if (typeof allow === 'function') await allow(code);
    else {
      assert.ok(allow === true || allow === 'write' || allow === 'blockedStorage');
      const status = await consent(desktop, confirm, 'approveFull');
      assert.ok(status.devices.at(-1)?.fullAccess === true);
    }
  }
  if (allow === 'blockedStorage') {
    const result = phone.getByRole('heading', { name: /无法保存到浏览器|电脑没有批准连接/ });
    await result.waitFor();
    assert.equal(await result.innerText(), '无法保存到浏览器');
    assert.equal(await phone.getByText('核对清单', { exact: true }).count(), 0);
    return;
  }
  if (firstTask) await phone.getByText(firstTask, { exact: true }).waitFor();
  else await authorizedPage(phone);
  assert.ok(await phone.evaluate(async () => {
    const request = indexedDB.open('dovun-mobile-v1');
    const record = await new Promise((resolve, reject) => {
      request.onerror = reject;
      request.onsuccess = () => {
        const store = request.result.transaction('identity').objectStore('identity');
        const read = store.get('current');
        read.onsuccess = () => resolve(read.result);
        read.onerror = reject;
        request.result.close();
      };
    });
    return !record.keys.privateKey.extractable && record.keys.privateKey.type === 'private';
  }));
  assert.equal(await phone.evaluate(token => [
    location.href, JSON.stringify(history.state), JSON.stringify(localStorage),
    JSON.stringify(sessionStorage), document.body.innerHTML,
  ].every(text => !text.includes(token)), url.split('=')[1]), true);
  // Used only in memory by the expired-invitation regression.
  return url;
}
