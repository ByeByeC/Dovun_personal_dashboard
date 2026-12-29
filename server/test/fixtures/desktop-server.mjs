import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { isAbsolute, join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// Only start the server inside a disposable home created by withDesktopSample.
export async function withDesktopServer(env, origin, check, { resources } = {}) {
  assert.ok(env.HOME && env.HOME !== process.env.HOME && env.DOVUN_DATA_DIR.startsWith(env.HOME + sep));
  assert.ok(env.DATABASE_URL.startsWith('file:' + env.HOME.replaceAll('\\', '/') + '/'));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  assert.notEqual(port, 47317);
  const api = 'http://127.0.0.1:' + port;
  if (resources) {
    assert.ok(process.platform === 'darwin' && isAbsolute(resources) && resources.endsWith('/Dovun.app/Contents/Resources'));
  }
  const executable = resources ? join(resources, 'node.exe') : process.execPath;
  const args = resources ? [join(resources, 'server/dist/index.js')]
    : ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../../src/index.ts', import.meta.url))];
  const child = spawn(executable, args, {
    cwd: env.HOME, env: { ...env, DOVUN_PACKAGED: '1', PORT: String(port), CLIENT_ORIGIN: origin ?? api },
  });
  const closed = once(child, 'close');
  let output = '', sequence = 0;
  const values = [];
  child.stderr.on('data', chunk => { output += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { output += line + '\n'; });
  const expectLine = async (expected, timeout) => {
    await new Promise((resolve, reject) => {
      const done = () => { lines.off('line', read); child.off('close', early); clearTimeout(timer); };
      function early(code) { done(); reject(Error('Fixture server exited before readiness (' + code + ')')); }
      const timer = setTimeout(() => { done(); reject(Error('Desktop handshake failed')); }, timeout);
      function read(line) { if (line === expected) { done(); resolve(); } }
      lines.on('line', read);
      child.once('close', early);
    });
  };
  try {
    await expectLine('dovun-local-ready', 30_000);
    async function issue() {
      const ticket = randomBytes(32).toString('hex');
      values.push(ticket);
      const ready = expectLine('dovun-login-ready ' + ++sequence, 3000);
      child.stdin.write('dovun-login ' + sequence + ' ' + ticket + '\n');
      await ready;
      return ticket;
    }
    // This handle is scoped to the disposable child above. Never select a
    // running application by PID, name or port. The parent and test clock run on.
    async function whileUnresponsive(action) {
      assert.notEqual(process.platform, 'win32');
      const resume = () => child.kill('SIGCONT');
      assert.ok(child.kill('SIGSTOP'));
      process.once('exit', resume);
      let timedOut = false;
      const watchdog = setTimeout(() => { timedOut = true; resume(); }, 60_000);
      try {
        await action();
        assert.ok(!timedOut, 'The test server exceeded its suspension limit');
      } finally {
        clearTimeout(watchdog);
        process.off('exit', resume);
        resume();
      }
    }
    await check({ api, issue, whileUnresponsive });
  } finally {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    await closed;
    clearTimeout(timer);
    assert.equal(/owner-token=|bootstrapToken|owner access key|dovun_session=/i.test(output) || values.some(ticket => output.includes(ticket)), false);
  }
}
