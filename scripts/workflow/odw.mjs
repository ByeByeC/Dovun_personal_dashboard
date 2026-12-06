import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = promisify(execFile);
const repository = fileURLToPath(new URL('../../', import.meta.url));
const templates = new Map([
  ['probe', 'probe.js'],
  ['component_contract_review', 'component-contract-review.js'],
]);
const odwid = /^\d{8}-\d{6}-[a-f0-9]{6}$/;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/;
const states = new Set(['pending', 'queued', 'starting', 'running', 'waiting', 'pausing', 'paused', 'done', 'failed', 'stopped', 'stale', 'abandoned']);
const terminal = new Set(['done', 'failed', 'stopped', 'stale', 'abandoned']);

const stateDir = process.env.DOVUN_ODW_HOME || join(homedir(), '.local', 'state', 'dovun-odw');
const installed = join(homedir(), '.local', 'libexec', 'dovun-odw', '3c48fb1a5b', 'odw');
const binary = process.env.DOVUN_ODW_BIN || (existsSync(installed) ? installed : 'odw');
if (!isAbsolute(stateDir) || (binary !== 'odw' && !isAbsolute(binary))) {
  throw new Error('DOVUN_ODW_HOME and DOVUN_ODW_BIN must be absolute paths');
}
const root = join(stateDir, 'runs');
const requestDir = join(stateDir, 'requests');
const inbox = join(stateDir, 'events');
const config = join(stateDir, 'config.json');
const hook = join(stateDir, 'notice-v1.mjs');

async function invoke(args) {
  try {
    return (await cli(binary, [...args, '--config', config, '--runs-root', root], {
      cwd: repository,
      timeout: 20000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      shell: false,
      env: { ...process.env, NO_COLOR: '1' },
    })).stdout.trim();
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('ODW is not installed or DOVUN_ODW_BIN points to a missing executable');
    throw new Error('ODW did not acknowledge the request: ' + String(error.code ?? 'unknown'));
  }
}

async function prepare() {
  for (const dir of [stateDir, root, requestDir, inbox]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const hookContent = await readFile(new URL('./odw-notice.mjs', import.meta.url), 'utf8');
  await ensureSameFile(hook, hookContent);
  const content = {
    defaultAdapter: 'codex',
    notify: { command: [process.execPath, hook, inbox], on: ['done', 'failed', 'stopped', 'waiting'] },
  };
  await ensureSameFile(config, JSON.stringify(content) + '\n');
}

// Do not overwrite a live worker's config or notification program on another invocation.
async function ensureSameFile(path, content) {
  try {
    await writeFile(path, content, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (await readFile(path, 'utf8') !== content) throw new Error('Existing ODW control files differ; use a fresh DOVUN_ODW_HOME');
  }
}

function knownId(id) {
  if (!odwid.test(id ?? '')) throw new Error('Expected a Dovun ODW run ID');
  return id;
}

async function status(id) {
  const text = await invoke(['status', knownId(id)]);
  const line = text.split('\n').find((line) => line.startsWith(id + '  ['));
  const state = line?.slice(id.length + 3).split(']', 1)[0];
  if (!states.has(state)) throw new Error('Unrecognized ODW run status; no action taken');
  return { runId: id, state };
}

async function start(template, requestId, mode) {
  if (!templates.has(template) || !identifier.test(requestId ?? '')) throw new Error('Expected an allowlisted template and an alphanumeric request ID');
  let input;
  if (template === 'probe') {
    mode ??= 'pass';
    if (!['pass', 'fail', 'hold'].includes(mode)) throw new Error('Probe mode must be pass, fail or hold');
    input = { mode };
  } else {
    if (mode !== undefined) throw new Error('Review template does not accept arbitrary input');
    const model = process.env.DOVUN_ODW_REVIEW_MODEL;
    if (!modelId.test(model ?? '')) throw new Error('Set DOVUN_ODW_REVIEW_MODEL to an installed Codex model ID');
    input = { model };
  }
  const identity = { template, input };
  const lock = join(requestDir, requestId);
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let saved;
    try { saved = JSON.parse(await readFile(join(lock, 'receipt.json'), 'utf8')); }
    catch { throw new Error('Start receipt not finalized; inspect ODW before issuing a new request ID'); }
    if (JSON.stringify(saved.identity) !== JSON.stringify(identity)) throw new Error('Request ID already used for different inputs');
    return { runId: knownId(saved.runId), requestId, reused: true };
  }
  // A timeout may hide a successful detached launch. Keep the lock and fail closed.
  const out = await invoke([
    'run', fileURLToPath(new URL('./odw-templates/' + templates.get(template), import.meta.url)),
    '--args', JSON.stringify(input), '--detach', '--untrusted', '--permissions', 'read',
    '--deadline', '900',
  ]);
  const ids = out.split('\n').map(line => line.trim()).filter(line => odwid.test(line));
  if (ids.length !== 1) throw new Error('ODW start receipt did not identify exactly one run; inspect before retrying');
  const [runId] = ids;
  await writeFile(join(lock, 'receipt.json'), JSON.stringify({ identity, runId }) + '\n', { flag: 'wx', mode: 0o600 });
  return { runId, requestId, reused: false };
}

async function main([action, ...args]) {
  if (action === 'start' && args.length >= 2 && args.length <= 3) {
    await prepare();
    return start(...args);
  }
  if (!['status', 'events', 'result', 'stop'].includes(action) || args.length !== 1) {
    throw new Error('Usage: odw.mjs start <probe|component_contract_review> <requestId> [probe-mode] | <status|events|result|stop> <runId>');
  }
  knownId(args[0]);
  await prepare();
  const run = await status(args[0]);
  if (action === 'status') return run;
  if (action === 'events') {
    const names = (await readdir(inbox)).filter(name => name.startsWith(run.runId + '-') && name.endsWith('.json'));
    const events = (await Promise.all(names.map(async name => JSON.parse(await readFile(join(inbox, name), 'utf8')))))
      .filter(event => event.runId === run.runId && typeof event.receivedAt === 'string' && states.has(event.state))
      .map(({ runId, state, receivedAt }) => ({ runId, state, receivedAt }))
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    return { ...run, events };
  }
  if (action === 'result') {
    if (run.state !== 'done') throw new Error('ODW run is not done: ' + run.state);
    return { ...run, result: JSON.parse(await invoke(['result', run.runId])) };
  }
  if (terminal.has(run.state)) return { ...run, stopRequested: false };
  await invoke(['stop', run.runId]);
  return { ...run, stopRequested: true };
}

try {
  process.stdout.write(JSON.stringify(await main(process.argv.slice(2))) + '\n');
} catch (error) {
  process.stderr.write(JSON.stringify({ error: error.message }) + '\n');
  process.exitCode = 1;
}
