// These records are synthetic. They never count as device or billing evidence.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { summarizeMatrix, summarizeNetwork } from './network-summary.mjs';

const meter = { 采样: 3, 发送: 103, 接收: 214, 未分类: 35, 读取失败: 0 };
const read = { 步骤: '首读', 路径: '中继', 毫秒: 140, 失败: null };
const lost = { 步骤: '自动恢复', 路径: '未知', 毫秒: null, 失败: '协商' };
const batch = (connections = []) => ({
  设备: '同机演练', 场景: '切网', 连接: connections, 转发端出站字节: null, 同口径账单字节: null,
});
const input = batch([
  { 尝试: [read, lost, { ...read, 步骤: '人工重试', 毫秒: 2700 }], 读数: meter },
  { 尝试: [{ ...read, 毫秒: 100, 路径: '直连' }], 读数: null },
  { 尝试: [{ ...lost, 步骤: '首读' }], 读数: null },
]);

test('one cumulative reading per connection, separate attempts, failures and recovery timing', () => {
  const { 首读, 自动恢复, 人工重试, 浏览器, 对账 } = summarizeNetwork(input);
  assert.equal(首读.尝试, 3);
  assert.equal(首读.成功, 2);
  assert.equal(首读.成功率, 2 / 3);
  assert.deepEqual([首读.中位毫秒, 首读.P95毫秒], [120, 140]);
  assert.deepEqual(首读.路径, { 直连: 1, 中继: 1, 未知: 0 });
  assert.deepEqual(首读.失败, { 协商: 1 });
  assert.equal(自动恢复.成功率, 0);
  assert.equal(自动恢复.中位毫秒, null);
  assert.equal(人工重试.中位毫秒, 2700);
  assert.equal(浏览器.中继发送, 103);
  assert.equal(浏览器.中继接收, 214);
  assert.equal(浏览器.未分类, 35);
  assert.equal(浏览器.缺读数, 2);
  assert.equal(对账.账单减出站, null);
});

test('unmeasured bytes are unknown, observed zero is zero, no samples never count as measured', () => {
  const sample = { ...meter, 发送: 0, 接收: 0, 未分类: 0 };
  for (const 读数 of [null, { ...sample, 采样: 0 }, sample]) {
    const { 浏览器, 人工重试 } = summarizeNetwork(batch([{ 尝试: [read], 读数 }]));
    assert.equal(浏览器.中继发送, 读数 === sample ? 0 : null);
    assert.equal(浏览器.缺读数, 读数 === sample ? 0 : 1);
    assert.equal(人工重试.成功率, null);
  }
  const failed = summarizeNetwork(batch([{ 尝试: [read], 读数: { ...sample, 采样: 1, 读取失败: 1 } }]));
  assert.equal(failed.浏览器.中继接收, null);
  assert.equal(failed.浏览器.读取失败, 1);
  const unknown = summarizeNetwork(batch([{ 尝试: [{ ...read, 路径: '未知' }],
    读数: { ...sample, 采样: 1, 读取失败: 1, 未分类: 109 } }]));
  assert.equal(unknown.浏览器.未分类, 109);
  assert.equal(unknown.浏览器.中继发送, null);
  assert.equal(unknown.浏览器.观测有缺口, true);
});

test('successful reads cannot establish a forced relay unless a relay path was observed', () => {
  const data = { ...input, 场景: '强制中继', 转发端出站字节: 400, 同口径账单字节: 413 };
  const result = summarizeNetwork(data);
  assert.equal(result.首读.成功, 2);
  assert.equal(result.首读.路径.中继, 1);
  assert.equal(result.首读.核实中继比例, 1 / 3);
  assert.equal(result.自动恢复.核实中继比例, 0);
  assert.equal(result.对账.账单减出站, 13);
  assert.equal(result.浏览器.中继发送, 103);
  assert.equal(summarizeNetwork({ ...data, 同口径账单字节: null }).对账.账单减出站, null);
});

test('WSS counts each connection once, separate from ICE samples, quota reservations and bills', () => {
  const relay = { 尝试: [read, { ...read, 步骤: '人工重试' }], 读数: { 发送: 390, 接收: 630 } };
  const direct = { 尝试: [{ ...read, 路径: '直连' }], 读数: { ...meter, 发送: 0, 接收: 0 } };
  const data = { ...batch([relay, direct, { 尝试: [lost], 读数: null }]), 转发方式: 'WSS' };
  const result = summarizeNetwork(data);
  assert.equal(result.转发方式, 'WSS');
  assert.equal(result.浏览器.有读数, 2);
  assert.equal(result.浏览器.缺读数, 1);
  assert.equal(result.浏览器.中继发送, 390);
  assert.equal(result.浏览器.中继接收, 630);
  assert.equal(result.浏览器.未分类, 35);
  assert.equal(result.浏览器.观测有缺口, true);
  assert.equal(result.对账.转发端出站字节, null);
  assert.equal(result.对账.同口径账单字节, null);
  const reopened = { ...relay, 尝试: [{ ...read, 步骤: '原授权重开', 毫秒: 52 }] };
  const phases = summarizeNetwork({ ...data, 连接: [relay, reopened] });
  assert.equal(phases.首读.中位毫秒, 140);
  assert.equal(phases.原授权重开.中位毫秒, 52);
  assert.equal(phases.自动恢复.尝试, 0);
  assert.equal(phases.浏览器.中继发送, 780);
  assert.equal(summarizeNetwork({ ...input, 转发方式: 'TURN' }).转发方式, 'TURN');
  for (const 转发方式 of ['TURN', 'other', null]) assert.throws(() => summarizeNetwork({ ...data, 转发方式 }));
  assert.throws(() => summarizeNetwork(batch([relay])));
  const invalid = item => assert.throws(() => summarizeNetwork({ ...data, 连接: [item] }));
  invalid({ ...relay, 读数: meter });
  invalid({ ...relay, 尝试: [lost] });
  invalid({ ...relay, 尝试: [read, ...direct.尝试] });
  invalid({ ...relay, 读数: { ...relay.读数, 发送: 0 } });
  invalid({ ...relay, 读数: { ...relay.读数, 设备: 'x' } });
  invalid({ ...direct, 读数: meter });
});

test('failed read after a WSS handshake retains its traffic but never increases successful attempts', () => {
  const failed = { 步骤: '首读', 毫秒: null, 失败: '读取', 路径: '中继' };
  const data = { ...batch([{ 尝试: [failed, lost], 读数: { 发送: 111, 接收: 202 } }]), 转发方式: 'WSS' };
  const report = summarizeNetwork(data);
  assert.equal(report.首读.成功, 0);
  assert.equal(report.首读.失败.读取, 1);
  assert.equal(report.自动恢复.成功率, 0);
  assert.equal(report.浏览器.中继发送, 111);
  assert.equal(report.浏览器.中继接收, 202);
  assert.equal(report.浏览器.观测有缺口, true);
  data.连接[0].读数.接收 = 0;
  assert.equal(summarizeNetwork(data).浏览器.中继发送, 111);
  assert.throws(() => summarizeNetwork({ ...data, 连接: [{ 尝试: [failed], 读数: { 发送: 0, 接收: 0 } }] }));
  assert.throws(() => summarizeNetwork({ ...data, 连接: [{ 尝试: [read], 读数: { 发送: 111, 接收: 0 } }] }));
  data.连接[0].尝试.push({ ...read, 路径: '直连' });
  assert.throws(() => summarizeNetwork(data));
});

test('matrix separates platforms, local rehearsals, fault cases, and unconfirmed automatic recovery', () => {
  const device = { ...input, 设备: 'iPhone Safari', 转发方式: 'TURN' };
  const report = summarizeMatrix([input, device, { ...device, 场景: '睡眠唤醒' }]);
  assert.equal(report.同机演练批次, 1);
  assert.equal(report.其他故障试验[0].输入序号, 3);
  assert.equal(report.未记录组合, 9);
  assert.equal(report.真机网络.length, 10);
  assert.ok(report.真机网络.filter(r => r.设备 === '安卓 Chrome').every(r => !r.批次.length));
  const [result] = report.真机网络.find(r => r.设备 === 'iPhone Safari' && r.场景 === '切网').批次;
  assert.equal(result.输入序号, 2);
  assert.deepEqual(result.需复核, ['仅人工重试成功', '路径或字节观测不完整', '缺转发端出站读数']);
  assert.equal(result.首读.尝试, 3);
  assert.equal(summarizeMatrix([]).未记录组合, 10);
  assert.equal(summarizeMatrix([input]).未记录组合, 10);
});

test('matrix keeps forced TURN and WSS observations apart and flags missing direct and reopen evidence', () => {
  const wss = { ...batch([{ 尝试: [read], 读数: { 发送: 70, 接收: 60 } }]), 设备: '安卓 Chrome',
    场景: '强制中继', 转发方式: 'WSS', 转发端出站字节: 188 };
  const turn = { ...wss, 转发方式: 'TURN', 连接: [{ 尝试: [{ ...read, 毫秒: 700, 路径: '直连' }],
    读数: { ...meter, 发送: 0, 接收: 0, 未分类: 0 } }] };
  const result = summarizeMatrix([turn, wss, { ...wss, 场景: '同网' }]);
  assert.equal(result.未记录组合, 8);
  const find = name => result.真机网络.find(r => r.设备 === '安卓 Chrome' && r.场景 === name).批次;
  const [first, second] = find('强制中继');
  assert.equal(first.首读.中位毫秒, 700);
  assert.deepEqual(first.需复核, ['未确认中继首读', '未测到中继流量']);
  assert.equal(second.首读.中位毫秒, 140);
  assert.deepEqual(second.需复核, []);
  assert.deepEqual(find('同网')[0].需复核, ['未确认同网直连', '未确认原授权重开']);
  assert.throws(() => summarizeMatrix([{ ...wss, 私人信息: 'not accepted' }]));
});

test('invalid times, unrecognized fields and counter overflow fail closed', () => {
  const check = (event, 读数 = meter) => summarizeNetwork(batch([{ 尝试: [event], 读数 }]));
  assert.throws(() => check({ ...read, 毫秒: null }));
  assert.throws(() => check({ ...lost, 毫秒: 9 }));
  assert.throws(() => check({ ...read, 失败: 'other' }));
  assert.throws(() => check(read, { ...meter, 发送: -1 }));
  assert.throws(() => check(read, { ...meter, 读取失败: 4 }));
  assert.throws(() => check(read, { ...meter, 采样: 0 }));
  assert.throws(() => check(read, { ...meter, ip: 'x' }));
  assert.throws(() => summarizeNetwork(batch()));
  const big = { 尝试: [read], 读数: { ...meter, 接收: Number.MAX_SAFE_INTEGER } };
  assert.throws(() => summarizeNetwork(batch([big, big])));
});

test('CLI never prints input values on malformed or unexpected input', () => {
  const path = fileURLToPath(new URL('./network-summary.mjs', import.meta.url));
  const run = input => spawnSync(process.execPath, [path], { input, encoding: 'utf8' });
  const ok = run(JSON.stringify(input));
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).设备, '同机演练');
  const matrix = spawnSync(process.execPath, [path, '--matrix'], { input: JSON.stringify([input]), encoding: 'utf8' });
  assert.equal(matrix.status, 0);
  assert.equal(JSON.parse(matrix.stdout).未记录组合, 10);
  for (const text of ['private-fixture', JSON.stringify({ ...input, raw: 'private-fixture' }),
    JSON.stringify({ ...input, 设备: 'private-fixture' })]) {
    const result = run(text);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes('private-fixture'));
  }
});
