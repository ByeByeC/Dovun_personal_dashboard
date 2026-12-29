import assert from 'node:assert/strict';
import test from 'node:test';
import { coordinate } from './local-coordinator.mjs';

async function fixture(t) {
  const answers = [];
  const { origin, ticket, close } = await coordinate({
    script: '', offer: { type: 'offer', sdp: 'fixture' }, iceServers: [],
    onAnswer: answer => answers.push(answer),
  });
  t.after(close);
  const request = (path, body, headers = {}) => fetch(origin + path, {
    method: 'POST', headers: { origin, 'X-Probe-Ticket': ticket, ...headers }, body,
  });
  return { answers, request };
}

test('会合只允许本机同源的一轮协商，不能代理工作区路径', async t => {
  const { answers, request } = await fixture(t);
  for (const path of ['/api/tasks', '/mcp', '/answer', '/offer?extra=1']) {
    assert.equal((await request(path)).status, 403);
  }
  assert.equal((await request('/offer', '', { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await request('/offer', '', { 'X-Probe-Ticket': '' })).status, 403);
  const response = await request('/offer');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { offer: { type: 'offer', sdp: 'fixture' }, iceServers: [] });
  assert.equal((await request('/offer')).status, 403);
  assert.equal((await request('/answer', 'fixture')).status, 204);
  assert.equal((await request('/answer', 'replay')).status, 403);
  assert.deepEqual(answers, [{ type: 'answer', sdp: 'fixture' }]);
});

test('超大消息和非本机候选不会交给桌面连接模块', async t => {
  for (const [sdp, expected] of [
    ['文'.repeat(6000), 413],
    ['a=candidate:1 1 UDP 123 192.0.2.40 8000 typ host', 403],
  ]) {
    const { answers, request } = await fixture(t);
    assert.equal((await request('/offer')).status, 200);
    assert.equal((await request('/answer', sdp)).status, expected);
    assert.equal(answers.length, 0);
  }
});
