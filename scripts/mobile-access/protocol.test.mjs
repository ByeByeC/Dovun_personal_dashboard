import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  MAX_MOBILE_FRAME_BYTES, mobileRequestSchema, mobileResponseSchema,
} from '../../server/src/mobile-access/protocol.ts';
import { PROBE_TASK_ID, readProbe } from '../../server/src/mobile-access/read-probe.ts';

const envelope = { v: 1, requestId: randomUUID() };
const read = { ...envelope, op: 'task.read', taskId: PROBE_TASK_ID };
const task = { id: PROBE_TASK_ID, title: '核对手机连接', listId: 'probe', completed: false, revision: 1 };
const ask = request => readProbe(JSON.stringify(request));
function reject(frame, code = 'INVALID_FRAME', requestId = null) {
  const response = readProbe(frame);
  assert.deepEqual(response, { v: 1, op: 'error', requestId, code });
  assert.ok(mobileResponseSchema.safeParse(response).success);
}

test('只返回一条固定模拟任务，调用方改动结果不会污染下次读取', () => {
  const response = ask(read);
  assert.deepEqual(response, { ...envelope, op: 'task.result', task });
  assert.ok(mobileResponseSchema.safeParse(response).success);
  response.task.completed = true;
  const requestId = randomUUID();
  assert.deepEqual(ask({ ...read, requestId }), { ...envelope, requestId, op: 'task.result', task });
  reject(JSON.stringify({ ...read, taskId: 'another-task' }), 'NOT_ALLOWED', read.requestId);
});

test('预留操作格式正确也无权提交、回查或订阅', () => {
  for (const fields of [
    { op: 'task.submit', command: { action: 'create', listId: 'probe', title: '尝试新增' } },
    { op: 'task.submit', command: { action: 'complete', taskId: PROBE_TASK_ID, expectedRevision: 1 } },
    { op: 'receipt.read', submissionId: randomUUID() },
    { op: 'tasks.subscribe', listId: 'probe', after: 0 },
  ]) {
    const request = { ...envelope, ...fields };
    assert.ok(mobileRequestSchema.safeParse(request).success);
    reject(JSON.stringify(request), 'NOT_ALLOWED', request.requestId);
  }
  assert.deepEqual(ask(read).task, task);
});

test('兼容性检查先于业务处理，错误不会回显原始帧', () => {
  for (const v of [0, 2, '1', null, true]) reject(JSON.stringify({ ...read, v }), 'UNSUPPORTED_VERSION');
  for (const frame of [
    null, new Uint8Array(), read, '', '{', 'true', '[]', 'null', JSON.stringify([read]),
    JSON.stringify({ ...read, v: undefined }), JSON.stringify({ ...read, requestId: 'private-data' }),
  ]) reject(frame);
});

test('拒绝任意地址、跨权限操作、伪造身份和嵌套非法字段', () => {
  for (const path of ['/api/tasks', '/mcp', 'https://peer.invalid', '../files', '%2Fapi', 'file:///data']) {
    for (const extra of [{ path }, { url: path }, { taskId: path }, { op: path }]) {
      reject(JSON.stringify({ ...read, ...extra }));
    }
  }
  for (const extra of [
    { method: 'GET' }, { headers: {} }, { workspaceId: 'local' }, { owner: true }, { token: 'private-data' },
    { op: 'harness.run' }, { op: 'sync.bind' }, { op: 'task.result' }, { taskId: ['probe'] },
    { constructor: {} }, { ['__proto__']: {} },
  ]) reject(JSON.stringify({ ...read, ...extra }));
  for (const fields of [
    { op: 'task.submit', command: { action: 'create', title: '草稿', listId: 'probe', path: '/api/tasks' } },
    { op: 'task.submit', command: { action: 'complete', taskId: task.id, expectedRevision: 0 } },
    { op: 'tasks.subscribe', listId: 'probe', after: -1 },
    { op: 'tasks.subscribe', listId: 'probe', after: Number.MAX_SAFE_INTEGER + 1 },
    { op: 'receipt.read', submissionId: '../another' },
  ]) reject(JSON.stringify({ ...envelope, ...fields }));
});

test('限制单帧 UTF-8 字节数，包含多字节文本', () => {
  const frame = JSON.stringify(read).padEnd(MAX_MOBILE_FRAME_BYTES);
  assert.deepEqual(readProbe(frame).task, task);
  reject(frame + ' ', 'FRAME_TOO_LARGE');
  const large = JSON.stringify({ ...read, taskId: '文'.repeat(Math.ceil(MAX_MOBILE_FRAME_BYTES / 3)) });
  assert.ok(large.length < MAX_MOBILE_FRAME_BYTES);
  reject(large, 'FRAME_TOO_LARGE');
});

test('手机只解析版本匹配且没有私有附加字段的任务、回执、事件和错误', () => {
  for (const fields of [
    { op: 'task.result', task },
    { op: 'receipt.result', submissionId: randomUUID(), taskId: task.id, revision: 2 },
    { op: 'tasks.event', cursor: 2, task },
    { op: 'error', code: 'REVISION_CONFLICT' },
  ]) {
    const reply = { ...envelope, ...fields };
    assert.ok(mobileResponseSchema.safeParse(reply).success);
    for (const extra of [{ v: 2 }, { stack: 'private-data' }, { task: { ...task, documents: [] } }]) {
      assert.equal(mobileResponseSchema.safeParse({ ...reply, ...extra }).success, false);
    }
  }
});
