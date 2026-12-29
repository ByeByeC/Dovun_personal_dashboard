import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, webkit } from 'playwright';

const splash = new URL('../desktop/splash/index.html', import.meta.url).href;

for (const engine of [chromium, webkit]) {
  test('独立启动页 · ' + engine.name(), async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const locale of ['zh-CN', 'en-US']) {
      const english = locale === 'en-US';
      const page = await browser.newPage({
        locale, viewport: { width: english ? 390 : 640, height: 640 },
        colorScheme: english ? 'dark' : 'light',
      });
      page.setDefaultTimeout(2500);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(() => {
        // 模拟服务在首屏加载前已失败。这里没有全局错误回调或来自宿主的 eval。
        window.calls = [];
        window.phase = { state: 'failed', problem: 'portBusy' };
        window.__TAURI__ = { core: { async invoke(name) {
          if (name === 'launcher_status') return window.phase;
          window.calls.push(name);
          if (name === 'launcher_retry') {
            if (window.calls.length === 3) throw Error('private-fixture-value');
            window.phase = { state: 'starting' };
            // The command returns first. Only the next status poll sees the failure.
            setTimeout(() => {
              window.phase = { state: 'failed', problem: window.calls.length === 1 ? 'timeout' : 'dataUnavailable' };
            }, 30);
          }
        } } };
      });
      await page.goto(splash);
      const alert = page.getByRole('alert');
      const retry = page.getByRole('button', { name: english ? 'Retry' : '重试', exact: true });
      const quit = page.getByRole('button', { name: english ? 'Quit Dovun' : '退出 Dovun' });
      const see = async phrase => {
        await alert.filter({ hasText: phrase }).waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.ok((await retry.boundingBox()).height >= 44 && (await quit.boundingBox()).height >= 44);
      };
      await see('47317');
      assert.ok(await retry.evaluate(element => element === document.activeElement));
      await retry.evaluate(element => { element.click(); element.click(); });
      await see(english ? '60 seconds' : '60 秒');
      assert.deepEqual(await page.evaluate(() => window.calls), ['launcher_retry']);
      await page.keyboard.press('Enter');
      await see(english ? 'data folder' : '数据目录');
      await retry.click();
      await see(english ? 'launcher' : '启动器');
      assert.ok(!(await page.locator('body').innerText()).includes('private-fixture-value'));
      await quit.click();
      assert.deepEqual(await page.evaluate(() => window.calls), ['launcher_retry', 'launcher_retry', 'launcher_retry', 'launcher_quit']);
      assert.equal(page.url(), splash);
      assert.deepEqual(errors, []);
      await page.close();
    }
  });
}
