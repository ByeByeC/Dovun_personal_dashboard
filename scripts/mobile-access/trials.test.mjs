import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { summarizeTrials } from './trials.mjs';

const template = JSON.parse(readFileSync(new URL(
  '../../docs/goal-workspace/dovun-productization/trials/template.json', import.meta.url,
), 'utf8'));
const steps = ['下载', '系统提示', '安装', '进入今天', '保存首条', '扫码看到', '手机完成', '电脑确认'];
const trial = (...rows) => ({ 来源: '自愿实测', 首次试用: rows, 已有AI工具专项: [] });
const numbers = report => Object.values(report.目标对照).map(metric => metric.已确认);

// Generate synthetic participants only for these assertions. Never commit a filled record.
function participant(i = 1) {
  const row = structuredClone(template.首次试用[0]);
  row.代号 = 'P' + String(i).padStart(2, '0');
  row.平时使用开发工具 = i > 5;
  for (const step of steps) row[step] = { 结果: '完成', 秒: 45, 有指导: false };
  row.下载.秒 = 360;
  row.后续七日 = ['主动', '未操作', '未操作', '未操作', '未操作', '未操作', '主动'];
  row.次日找回 = '无需重扫找回';
  return row;
}

test('blank template and simulations cannot enter the real totals; confirmed blank placeholders are ignored', () => {
  assert.throws(() => summarizeTrials(template), /空白模板/);
  assert.throws(() => summarizeTrials({ ...trial(participant()), 来源: '演练' }), /演练/);
  const empty = summarizeTrials({ ...template, 来源: '自愿实测' });
  assert.equal(empty.首轮人数, 0);
  assert.equal(empty.已有AI工具专项.人数, 0);
  assert.match(empty.结论, /暂不判断/);
  assert.deepEqual(numbers(empty), [0, 0, 0, 0]);
});

test('thresholds 8, 8, 6, 5 include second 180, exclude setup time and keep the full denominator', () => {
  const rows = Array.from({ length: 10 }, (_, i) => participant(i + 1));
  for (const row of rows.slice(8)) row.保存首条.有指导 = true;
  for (const row of rows.slice(6)) row.后续七日[0] = '提醒';
  for (const row of rows.slice(5)) row.后续七日[6] = '未操作';
  const report = summarizeTrials(trial(...rows));
  assert.deepEqual(numbers(report), [8, 8, 6, 5]);
  assert.equal(report.首轮人数, 10);
  assert.equal(report.平时不用开发工具, 5);
  assert.equal(report.首次步骤.下载.中位秒数, 360);
  assert.equal(report.首次步骤.保存首条.有指导, 2);
  assert.equal(report.首次步骤.扫码看到.完成, 10);
  assert.equal(report.首次步骤.扫码看到.独立至此, 8);
  assert.equal(report.从进入今天到电脑确认.中位秒数, 180);
  assert.match(report.结论, /达到建议目标/);
  rows[0].电脑确认.秒++;
  assert.deepEqual(numbers(summarizeTrials(trial(...rows))), [8, 7, 6, 5]);
  assert.match(summarizeTrials(trial(...rows)).结论, /低于建议目标/);
  rows[0].平时使用开发工具 = true;
  assert.match(summarizeTrials(trial(...rows)).结论, /不足一半/);
  assert.match(summarizeTrials(trial(...rows.slice(0, 9))).结论, /暂不判断/);
});

test('guidance and missing timing do not produce a timed success; the first save can still qualify', () => {
  const a = participant(), b = participant(2), c = participant(3);
  a.扫码看到.有指导 = true;
  b.手机完成.秒 = null;
  c.安装.有指导 = null;
  a.系统提示 = { 结果: '无提示', 秒: 0, 有指导: false };
  c.下载.秒 = 16;
  const report = summarizeTrials(trial(a, b, c));
  assert.deepEqual(numbers(report), [2, 0, 3, 3]);
  assert.equal(report.待补或观察中, 2);
  assert.deepEqual(report.从进入今天到电脑确认, { 计时人数: 2, 中位秒数: 180 });
  assert.equal(report.首次步骤.系统提示.无提示, 1);
  assert.equal(report.首次步骤.系统提示.计时人数, 2);
});

test('abandonment and system blocks stay in the funnel; the following steps cannot become successes', () => {
  const a = structuredClone(template.首次试用[0]);
  Object.assign(a, { 代号: 'P01', 平时使用开发工具: false, 下载: { 结果: '放弃', 秒: 90, 有指导: false } });
  const b = { ...a, 代号: 'P02', 下载: { 结果: '完成', 秒: 10, 有指导: false }, 系统提示: { 结果: '失败', 秒: 40, 有指导: false } };
  const report = summarizeTrials(trial(a, b));
  assert.equal(report.首轮人数, 2);
  assert.equal(report.首次步骤.下载.放弃, 1);
  assert.equal(report.首次步骤.下载.中位秒数, 50);
  assert.equal(report.首次步骤.系统提示.失败, 1);
  assert.equal(report.首次步骤.安装.到达, 0);
  assert.deepEqual(numbers(report), [0, 0, 0, 0]);
  assert.throws(() => summarizeTrials(trial({ ...a, 手机完成: b.下载 })), /顺序/);
});

test('only distinct days with spontaneous activity count; reconnect, reminder, refusal and loss stay separate', () => {
  const a = participant(), b = participant(2), c = participant(3), d = participant(4);
  a.后续七日 = ['都有', '提醒', '提醒', '提醒', '提醒', '提醒', '提醒'];
  b.后续七日 = ['失访', '未操作', '主动', '失访', '主动', '失访', '失访'];
  b.次日找回 = '未试';
  c.后续七日.fill('未参加');
  c.次日找回 = '未试';
  d.后续七日.fill('未操作');
  d.次日找回 = '重扫后找回';
  const report = summarizeTrials(trial(a, b, c, d));
  assert.deepEqual(numbers(report), [4, 4, 1, 1]);
  assert.equal(report.次日找回.无需重扫找回, 1);
  assert.equal(report.次日找回.重扫后找回, 1);
  assert.equal(report.第1至7日[6].失访, 1);
  assert.equal(report.本周有失访, 1);
  assert.equal(report.本周有提醒后操作, 1);
  assert.equal(report.第1至7日[0].未参加, 1);
  const rest = Array.from({ length: 6 }, (_, i) => ({ ...participant(i + 5), 后续七日: Array(7).fill('提醒') }));
  assert.match(summarizeTrials(trial(a, b, c, d, ...rest)).结论, /缺失回访/);
});

test('automatic reconnection, manual retry, cache-only lookup and guidance stay separate on days 1 and 7', () => {
  const rows = Array.from({ length: 5 }, (_, i) => participant(i + 1));
  for (const [i, mode] of ['自动连回', '手动重试连回', '未连回', '自动连回', '重扫连回'].entries()) {
    Object.assign(rows[i], { 次日重连: mode, 次日找回有指导: i === 3 });
    rows[i].后续七日.fill('未操作');
  }
  rows[4].次日找回 = '重扫后找回';
  Object.assign(rows[1], { 第七日找回: '无需重扫找回', 第七日重连: '自动连回', 第七日找回有指导: false });
  const report = summarizeTrials(trial(...rows));
  const { 次日, 第七日 } = report.回访;
  assert.equal(次日.找回.无需重扫找回, 4);
  assert.equal(次日.重连.自动连回, 2);
  assert.equal(次日.独立找回, 4);
  assert.equal(次日.有指导找回, 1);
  assert.equal(次日.自动连回并独立找回, 1);
  assert.equal(第七日.重连.未记录, 4);
  assert.equal(第七日.自动连回并独立找回, 1);
  assert.deepEqual(numbers(report), [5, 5, 0, 0]);
});

test('old lookup rows do not imply automatic or independent recovery, and are never rewritten', () => {
  const row = participant();
  for (const key of ['次日重连', '次日找回有指导', '第七日重连', '第七日找回', '第七日找回有指导']) delete row[key];
  const { 回访, 次日找回 } = summarizeTrials(trial(Object.freeze(row)));
  assert.equal(次日找回.无需重扫找回, 1);
  assert.equal(回访.次日.独立找回, 0);
  assert.equal(回访.次日.找回但指导未知, 1);
  assert.equal(回访.次日.重连.未记录, 1);
  assert.equal(回访.第七日.找回.未试, 1);
});

test('refuses contradictory re-scan results and invented follow-ups after missed or unobserved days', () => {
  for (const changes of [
    { 次日重连: '重扫连回' }, { 次日重连: '手动重试连回', 次日找回: '重扫后找回' },
    { 第七日找回有指导: false }, { 第七日重连: 'private note' },
    { 次日找回有指导: 'no' }, { 第七日重连: '自动连回', 后续七日: Array(7).fill('失访') },
    { 第七日找回: '未找回', 后续七日: [...participant().后续七日.slice(0, 6), '待观察'] },
  ]) assert.throws(() => summarizeTrials(trial({ ...participant(), ...changes })), /请检查/);
});

test('a full set with ongoing follow-ups stays undecided; any unsafe event takes precedence including AI', () => {
  const rows = Array.from({ length: 10 }, (_, i) => participant(i + 1));
  rows[0].后续七日[6] = '待观察';
  const data = trial(...rows);
  data.已有AI工具专项.push({ 代号: 'P11', 结果: '找回', 有指导: true, 异常: [] });
  const report = summarizeTrials(data);
  assert.match(report.结论, /暂不判断/);
  assert.deepEqual(numbers(report), [10, 10, 10, 9]);
  assert.equal(report.已有AI工具专项.独立找回, 0);
  assert.equal(report.已有AI工具专项.找回, 1);
  for (const name of ['越权', '串数据', '丢改动', '重复执行']) {
    data.已有AI工具专项[0].异常 = [name];
    assert.match(summarizeTrials(data).结论, /暂停扩大/);
    assert.equal(summarizeTrials(data).异常人数[name], 1);
  }
});

test('rejects duplicate aliases across groups, overfull cohorts, invalid observations and free text', () => {
  assert.throws(() => summarizeTrials(trial(participant(), participant())), /重复/);
  assert.throws(() => summarizeTrials({ ...trial(participant()), 已有AI工具专项: [{ 代号: 'P01', 结果: '未试', 有指导: null, 异常: [] }] }), /重复/);
  assert.throws(() => summarizeTrials(trial(...Array.from({ length: 11 }, (_, i) => participant(i + 1)))), /分轮/);
  for (const mutate of [
    row => { row.代号 = 'example'; }, row => { row.备注 = 'anything'; }, row => { row.下载.秒 = -1; },
    row => { row.安装.秒 = 'text'; }, row => { row.安装.有指导 = 1; }, row => { row.安装.结果 = '无提示'; },
    row => { row.次日找回 = '其他'; }, row => { row.后续七日[0] = '失访'; }, row => { row.后续七日.pop(); },
    row => { row.后续七日[3] = '待观察'; }, row => { row.异常 = ['other']; },
  ]) {
    const row = participant();
    mutate(row);
    assert.throws(() => summarizeTrials(trial(row)), /请检查/);
  }
});

test('CLI prints aggregate counts only and never echoes invalid JSON, private fields, paths or aliases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dovun-trials-'));
  const file = join(dir, 'private-fixture.json');
  const script = fileURLToPath(new URL('trials.mjs', import.meta.url));
  function run(raw) {
    writeFileSync(file, raw, { mode: 0o600 });
    const result = spawnSync(process.execPath, [script, file], { cwd: dir, encoding: 'utf8', timeout: 5000 });
    assert.doesNotMatch(result.stdout + result.stderr, /private-fixture|P01|PRIVATE|dovun-trials-/);
    return result;
  }
  try {
    const pass = run('\uFEFF' + JSON.stringify(trial(participant())));
    assert.equal(pass.status, 0);
    assert.match(pass.stdout, /登记人数 1/);
    assert.equal(run('{"PRIVATE":broken}').status, 1);
    assert.equal(run(JSON.stringify(trial({ ...participant(), PRIVATE: 'PRIVATE' }))).status, 1);
    assert.equal(run(JSON.stringify(template)).status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
