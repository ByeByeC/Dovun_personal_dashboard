// Isolated field probe. No desktop service, app database, owner API or user
// workspace. The separate pilot server owns WSS and optional relay issuance.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QRCodeSVG } from 'qrcode.react';
import { chromium } from 'playwright';
import { MobileAuthority } from '../../server/src/mobile-access/authority.ts';
import { listenMobile } from '../../server/src/mobile-access/desktop-transport.ts';
import { resumeRoom } from '../../server/src/mobile-access/handshake.ts';
import { decodeMobileRequest, mobileError } from '../../server/src/mobile-access/protocol.ts';
import { PIPE_PATH } from '../../server/src/mobile-access/signaling.ts';
import { TrustStore } from '../../server/src/mobile-access/trust-store.ts';
import { isProvisionedSite, readPilotToken } from './pilot-server.mjs';

const listId = 'pilot-sample';
const task = Object.freeze({ id: 'pilot-read', listId, revision: 1, completed: false, title: '只读样本 · 看一眼今天的计划' });

export async function sampleOnly(frame, device, active) {
  const request = decodeMobileRequest(frame);
  if (request.op === 'error') return request;
  const { requestId } = request;
  if (active() && device.lists.length === 1 && device.lists[0] === listId && request.listId === listId) {
    if (request.op === 'tasks.subscribe') return { v: 1, op: 'tasks.subscribed', listId, requestId };
    if (request.op === 'tasks.list' && !request.afterId && !request.query) {
      return { v: 1, op: 'tasks.page', listId, name: '隔离网络试验', requestId, next: null, tasks: [task] };
    }
  }
  return mobileError('NOT_ALLOWED', requestId);
}

export async function withReadOnlyTrial({ webUrl, desktopTokenFile, stun, ca, udp4, pipe = false }, run) {
  const origin = webUrl && new URL(webUrl);
  if (!origin || origin.protocol !== 'https:' || typeof pipe !== 'boolean' ||
      origin.origin + (pipe ? PIPE_PATH : '/mobile.html') !== webUrl ||
      (pipe && (isProvisionedSite(origin) || process.env.DOVUN_CHECK_PHONE_TOKEN_FILE))) {
    throw Error('INVALID_PILOT');
  }
  const token = await readPilotToken(desktopTokenFile);
  const home = await mkdtemp(join(tmpdir(), 'dovun-network-sample-'));
  let authority;
  try {
    const store = await TrustStore.load(home, randomBytes(32).toString('hex'));
    let reads = 0;
    authority = new MobileAuthority(store, webUrl, (entry, open) => listenMobile(entry, open, { token, stun, ca, udp4 }),
      async () => true, async (...args) => {
        const result = await sampleOnly(...args);
        if (result.op === 'tasks.page') reads++;
        return result;
      }, Date.now, await resumeRoom(store.desktop));
    await authority.act({ op: 'enable' });
    await authority.act({ op: 'invite' });
    await run({
      status: () => authority.status(),
      reads: () => reads,
      reconnect: () => authority.act({ op: 'reconnect' }),
      confirm: claimId => authority.act({ op: 'approve', claimId, lists: [listId], writeLists: [], questionLists: [], sessions: [] }),
      decline: claimId => authority.act({ op: 'reject', claimId }),
    });
  } finally {
    authority?.close();
    await rm(home, { recursive: true, force: true });
  }
}

export function showInvitation(page, invite) {
  const qr = renderToStaticMarkup(createElement(QRCodeSVG, {
    role: 'img', 'aria-label': '手机配对二维码', value: invite.url, size: 320, level: 'M', marginSize: 4,
  }));
  return page.setContent('<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src \'none\'">' +
    '<title>Dovun · 隔离网络试验</title><h1>只读网络试验</h1><p>请用测试手机扫码。仅提供一条虚构任务，两分钟内有效。不要截屏或转发。</p>' + qr);
}

// Only the local trial operator can register again. A retry keeps the original
// sample, browser identity and 30-minute deadline.
export async function retryIfInterrupted(trial, input, signal) {
  if (signal.aborted || trial.status().registration !== 'interrupted') return;
  const answer = await input.question('新连接暂时不可用。检查电脑网络后输入 retry 重试，关闭窗口可退出。 ', { signal });
  if (!signal.aborted && answer.trim() === 'retry') await trial.reconnect();
}

async function interactive() {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 2) throw Error('TTY_REQUIRED');
  const options = { webUrl: process.env.DOVUN_MOBILE_WEB_URL, stun: process.env.DOVUN_MOBILE_STUN,
    pipe: process.env.DOVUN_MOBILE_PILOT_WSS === '1',
    desktopTokenFile: process.env.DOVUN_MOBILE_PILOT_TOKEN_FILE };
  await withReadOnlyTrial(options, async trial => {
    const browser = await chromium.launch({ headless: false, handleSIGINT: false, handleSIGTERM: false });
    const consoleInput = createInterface({ input: process.stdin, output: process.stdout });
    const controller = new AbortController();
    const stop = () => controller.abort();
    const { signal } = controller;
    consoleInput.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    const timer = setTimeout(stop, 30 * 60_000);
    try {
      const page = await browser.newPage({ offline: true });
      page.once('close', stop);
      await showInvitation(page, trial.status().invite);
      while (!signal.aborted) {
        const invitation = trial.status().invite;
        if (!invitation) return;
        if (invitation.claimId) {
          await page.setContent('<h1>请核对手机数字</h1><h2>' + invitation.code + '</h2><p>核对后在终端确认。只提供一条虚构任务。</p>');
          const remaining = Math.max(1, invitation.expiresAt - Date.now());
          const answer = await consoleInput.question('是自己的测试设备且两端数字一致吗？输入 yes 确认，只允许读取样本。 ', {
            signal: AbortSignal.any([signal, AbortSignal.timeout(remaining)]),
          });
          if (answer.trim() !== 'yes') return await trial.decline(invitation.claimId);
          await trial.confirm(invitation.claimId);
          await page.setContent('<h1>已允许读取隔离样本</h1><p>关闭此窗口即结束本次试验。会话最多保留 30 分钟。</p>');
          while (!signal.aborted) {
            await retryIfInterrupted(trial, consoleInput, signal);
            await delay(1000, undefined, { signal });
          }
          return;
        }
        await delay(250, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted || error?.name !== 'AbortError') throw error;
    } finally {
      clearTimeout(timer);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      consoleInput.close();
      await browser.close();
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  interactive().catch(() => {
    console.error('试验已取消、已过期或配置不可用。请检查隔离入口和凭据文件权限。');
    process.exitCode = 1;
  });
}
