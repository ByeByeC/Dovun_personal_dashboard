import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, expect, it } from 'vitest';

import { OpenCodeHarnessRuntime } from './node-agent/harness-opencode.js';
import { changeOpenCodeSelection, readOpenCodeSettings } from './node-agent/harness-settings.js';

// Opt-in real probe: read the model selection from the isolated OpenCode service and prove the
// adapter reports native state, not a Dovun-local copy. It also proves tool permission is not
// advertised as a native OpenCode setting.
const real = process.env.DOVUN_REAL_OPENCODE_SETTINGS === '1';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let folder = '';
let child: ChildProcess | undefined;
let runtime: OpenCodeHarnessRuntime | undefined;

afterAll(async () => {
  await runtime?.close().catch(() => undefined);
  child?.kill('SIGTERM');
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}, 30_000);

async function startService(base: string) {
  const state = join(base, 'state');
  const data = join(base, 'data');
  await mkdir(state, { recursive: true });
  await mkdir(data, { recursive: true });
  child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', '4789', '--print-logs'], {
    env: { ...process.env, OPENCODE_DB: join(data, 'opencode.db'), OPENCODE_STATE_DIR: state, OPENCODE_DATA_DIR: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = createWriteStream(join(base, 'serve.log'));
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const text = await readFile(join(base, 'serve.log'), 'utf8').catch(() => '');
    const password = /password\s+(\S+)/.exec(text)?.[1];
    if (password) {
      const info = await fetch('http://127.0.0.1:4789/api/info', {
        headers: { authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') },
      }).catch(() => null);
      if (info?.ok) return password;
    }
    await sleep(200);
  }
  throw new Error('OpenCode service did not start');
}

function auth(password: string) {
  return { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from('opencode:' + password).toString('base64') };
}

it.runIf(real)('reads the native OpenCode model selection and keeps permissions project-owned', async () => {
  folder = await mkdtemp(join(tmpdir(), 'dovun-opencode-settings-'));
  const project = join(folder, 'project');
  await mkdir(project, { recursive: true });
  // The adapter's session checks compare against the resolved project path.
  const cwd = await realpath(project);
  await writeFile(join(cwd, 'opencode.json'), JSON.stringify({
    '$schema': 'https://opencode.ai/config.json',
    model: 'opencode/deepseek-v4.1-flash',
  }, null, 2) + '\n');
  const password = await startService(folder);
  process.env.OPENCODE_SERVICE_URL = 'http://127.0.0.1:4789';
  process.env.OPENCODE_PASSWORD = password;

  runtime = new OpenCodeHarnessRuntime(cwd, () => undefined, () => undefined);
  const started = await runtime.request('thread/start', { cwd });
  const threadId = String((started.thread as Record<string, unknown>).id);
  expect(threadId).not.toBe('');

  // A fresh session has no session-level model: OpenCode 2.4.1 records the effective model on
  // assistant messages, which is where the project-level model is observable.
  const initial = await runtime.readSelection();
  expect(initial.model).toBeNull();
  const turn = await runtime.request('turn/start', { input: [{ type: 'text', text: 'Reply OPENCODE_SETTINGS_OK and nothing else.' }], cwd });
  expect((turn.turn as Record<string, unknown>).status).toBe('inProgress');
  let messageModel: { providerID?: unknown; id?: unknown } | undefined;
  for (let attempt = 0; attempt < 90 && !messageModel; attempt += 1) {
    await sleep(500);
    const response = await fetch(`http://127.0.0.1:4789/api/session/${encodeURIComponent(threadId)}/message?limit=5`, { headers: auth(password) });
    const payload = JSON.parse(await response.text()) as { data?: Array<Record<string, unknown>> };
    const assistant = (payload.data ?? []).find((item) => item.type === 'assistant' && item.model);
    messageModel = assistant?.model as typeof messageModel;
  }
  expect(`${String(messageModel?.providerID)}/${String(messageModel?.id)}`).toBe('opencode/deepseek-v4.1-flash');

  const models = await runtime.request('model/list', {});
  const options = (models.data as Array<{ model: string }>).map((option) => option.model);
  expect(options).toContain('opencode/deepseek-v4.1-flash');

  // An explicitly set native model is what the session endpoint and Dovun read back; this is the
  // supported confirmation path, unlike the implicit project model above.
  const setNative = (model: string) => {
    const split = /^([^/]+)\/(.+)$/.exec(model);
    if (!split) throw new Error('unexpected model ' + model);
    return fetch(`http://127.0.0.1:4789/api/session/${encodeURIComponent(threadId)}/model`, {
      method: 'POST', headers: auth(password), body: JSON.stringify({ model: { providerID: split[1], id: split[2] } }),
    });
  };
  const confirmed = await setNative('opencode/deepseek-v4.1-flash');
  expect(confirmed.ok, await confirmed.text()).toBe(true);
  let selection = await runtime.readSelection();
  expect(selection.model).toBe('opencode/deepseek-v4.1-flash');

  const settings = await readOpenCodeSettings(runtime, selection);
  expect(settings.model).toBe(selection.model);
  expect(settings.catalogAvailable).toBe(true);
  expect(settings.models.map((model) => model.id)).toContain(selection.model);

  // A native change made directly on the service is what a fresh read reports back.
  const other = settings.models.find((model) => model.id !== selection.model);
  let nativeModelChange: string | null = null;
  if (other) {
    const changed = await setNative(other.id);
    expect(changed.ok, await changed.text()).toBe(true);
    const after = await runtime.readSelection();
    expect(after.model).toBe(other.id);
    nativeModelChange = `${selection.model} -> ${other.id}`;
    await setNative('opencode/deepseek-v4.1-flash');
  }

  // OpenCode tool permission is project-owned; Dovun must reject it instead of faking a native setting.
  expect(() => changeOpenCodeSelection(settings, { permissionMode: 'auto' }))
    .toThrow('OpenCode 工具权限由 Mac 项目规则决定');

  console.log(JSON.stringify({
    event: 'real-opencode-settings', projectModel: 'opencode/deepseek-v4.1-flash',
    sessionModelBeforeExplicitSet: initial.model, messageModel: 'opencode/deepseek-v4.1-flash',
    confirmedModel: selection.model, effort: selection.effort ?? null, catalog: options.length,
    nativeModelChange, permissionWrite: 'rejected',
  }));
}, 120_000);
