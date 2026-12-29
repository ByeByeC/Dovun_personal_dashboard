// Visit two real builds on the same isolated HTTPS origin. Do not export
// browser state, alter the device clock, or force worker activation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect } from '@playwright/test';
import { authorizedPage, button, pair } from './pairing-ui.mjs';
import { checkTaskReceipts } from './task-receipts.mjs';

const released = 'c758afb6b022104b1836039c02f5b113d254194b';
const previousBuild = '09615ec413fd3c503bf47a9c711accccfa6bab716f2f281976ed12760632b17c';

async function version(dir) {
  const source = await readFile(join(dir, 'mobile-shell.js'), 'utf8');
  const hash = /^const MOBILE_BUILD = "([a-f0-9]{64})";/.exec(source)?.[1];
  assert.ok(hash);
  return hash;
}

export async function buildPreviousPage(env) {
  assert.ok(env.HOME && env.HOME !== process.env.HOME && env.DOVUN_DATA_DIR.startsWith(env.HOME + '/'));
  const root = resolve(import.meta.dirname, '../..');
  const tree = join(env.HOME, 'released-page');
  const output = join(tree, 'dist-mobile');
  await mkdir(tree);
  // The release uses the same frontend dependencies. Only use local Git
  // objects and check the complete manifest against the published build.
  const archive = execFileSync('git', ['--no-lazy-fetch', 'archive', '--format=tar', released,
    'package.json', 'client/src', 'client/package.json', 'client/tsconfig.json', 'client/mobile.html',
    'server/src', 'server/package.json', 'scripts/build-mobile-web.mjs',
    'scripts/mobile-access/pilot-server.mjs', 'scripts/mobile-access/signal-service.mjs',
    'scripts/mobile-access/pipe-service.mjs'],
  { cwd: root, timeout: 15_000, maxBuffer: 64 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-'], { cwd: tree, input: archive, timeout: 15_000 });
  await symlink(join(root, 'node_modules'), join(tree, 'node_modules'), 'junction');
  execFileSync(process.execPath, ['scripts/build-mobile-web.mjs', '--outDir', output], { cwd: tree, env, timeout: 60_000 });
  assert.equal(await version(output), previousBuild, 'Old browser build differs from the released page');
  // Each server pins the literal worker source from its own revision. Boot
  // the released site with that revision instead of relaxing either check.
  const { startPilotServer } = await import(pathToFileURL(join(tree, 'scripts/mobile-access/pilot-server.mjs')).href);
  return { staticDir: output, startPilotServer };
}

export async function checkPageUpgrade({ launch, site, env, output, phone }) {
  const { entry } = site;
  assert.equal(new URL(entry).hostname, '127.0.0.1');
  assert.ok(env.DATABASE_URL.startsWith('file:' + env.HOME + '/'));
  const current = await version(output);
  assert.notEqual(current, previousBuild);
  const html = await readFile(join(output, 'mobile.html'), 'utf8');
  const currentScript = /<script [^>]*src="(\.\/assets\/mobile-[\w-]+\.js)"/.exec(html)?.[1];
  assert.ok(currentScript);
  const previousScript = './assets/mobile-Cb6sizum.js';
  const cache = 'dovun-mobile-shell:' + entry + ':';
  const script = page => page.locator('script[src]').getAttribute('src');
  const inspect = page => page.evaluate(async ({ entry, cache, current, previousBuild }) => {
    const registration = await navigator.serviceWorker.getRegistration(entry);
    const result = { active: registration?.active?.state, waiting: !!registration?.waiting,
      controlled: !!navigator.serviceWorker.controller, versions: [] };
    for (const hash of [previousBuild, current]) {
      const file = await caches.match(entry, { cacheName: cache + hash });
      if (file) result.versions.push((await file.text()).match(/mobile-[\w-]+\.js/)?.[0]);
    }
    return result;
  }, { entry, cache, current, previousBuild });
  const previousName = previousScript.split('/').pop();
  const currentName = currentScript.split('/').pop();
  // Check the resolved registration and cached HTML, not just that the
  // browser returned promises for both queries.
  const checkWorker = (page, controlled, waiting, versions) =>
    expect.poll(() => inspect(page), { timeout: 15_000 }).toEqual({ active: 'activated', controlled, waiting, versions });
  const title = '网页升级后只提交一次';
  const row = page => page.getByRole('listitem').filter({ hasText: title });
  const stored = sent => checkTaskReceipts(env.DATABASE_URL.slice(5), title, sent);
  const context = phone.context();
  let device;

  await launch(async ({ desktop, state }) => {
    await pair(desktop, phone, entry, '开启并显示二维码', 'write');
    device = (await state()).devices[0].id;
    assert.equal(await script(phone), previousScript);
    await checkWorker(phone, true, false, [previousName]);
    await phone.getByRole('textbox', { name: '新任务标题' }).fill(title);
    await button(phone, '添加').click();
    await row(phone).getByText('仅存手机').waitFor();
    await button(phone, '完成「' + title + '」').click();
    await phone.getByText(/^2 项改动/).waitFor();
    stored(false);
    console.log('旧版网页完成一次配对，新增与完成留在手机，电脑尚未收到');
  }, 'writes');

  await site.restart();
  // Don't reload the only client. Keep the old tab alive during the update.
  const opened = await context.newPage();
  opened.setDefaultTimeout(15_000);
  const response = await opened.goto(entry);
  assert.equal(await script(phone), previousScript);
  assert.equal(response.fromServiceWorker(), true);
  assert.equal(await script(opened), previousScript);
  await opened.getByText(/^2 项改动/).waitFor();
  await checkWorker(opened, true, true, [previousName, currentName]);
  stored(false);
  console.log('换版时原标签仍在使用旧网页，浏览器已下载新版并等待接管');

  // Observe the activation from the same origin, outside the mobile worker's
  // scope. Keeping that one page open must not hold the old version alive.
  const observer = await context.newPage();
  observer.setDefaultTimeout(10_000);
  await observer.goto(new URL('mobile-shell.js', entry).href);
  await phone.close();
  await opened.close();
  await checkWorker(observer, false, false, [currentName]);
  const next = await context.newPage();
  next.setDefaultTimeout(15_000);
  await observer.close();
  const navigation = await next.goto(entry);
  assert.equal(navigation.fromServiceWorker(), true);
  assert.equal(await script(next), currentScript);
  await checkWorker(next, true, false, [currentName]);
  await row(next).getByText('仅存手机').waitFor();
  await next.getByText(/^2 项改动/).waitFor();
  stored(false);
  console.log('关闭旧标签后新版接管，电脑仍离线，两项待交改动都在');

  await launch(async ({ state }) => {
    // Leave the new tab in the foreground. It should reconnect on its own.
    await row(next).getByText('电脑已确认').waitFor();
    await row(next).locator('.line-through').waitFor();
    await next.reload();
    await authorizedPage(next);
    await row(next).getByText('电脑已确认').waitFor();
    const access = await state();
    assert.ok(!access.invite && access.devices.length === 1 && access.devices[0].id === device && access.devices[0].online);
    stored(true);
    console.log('新版网页免重扫补交，刷新后仍为同一授权、一条已完成任务和两份回执');
  });
}
