// Local, aggregate-only report. No network, accounts, telemetry or persistent state.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const steps = ['下载', '系统提示', '安装', '进入今天', '保存首条', '扫码看到', '手机完成', '电脑确认'];
const desktop = steps.slice(0, steps.indexOf('保存首条') + 1);
const clock = steps.slice(steps.indexOf('保存首条'));
const blankStep = { 结果: '未到', 秒: null, 有指导: null };
const visits = [['次日', 0], ['第七日', 6]];
const outcomes = ['未试', '无需重扫找回', '重扫后找回', '未找回'];
const connections = ['自动连回', '手动重试连回', '重扫连回', '未连回'];
// Older sheets tracked next-day lookup only. Leave unobserved fields unknown.
const newFields = { 次日重连: null, 次日找回有指导: null,
  第七日找回: '未试', 第七日重连: null, 第七日找回有指导: null };
const template = {
  来源: '空白模板',
  首次试用: [{
    代号: null, 平时使用开发工具: null, ...Object.fromEntries(steps.map(name => [name, blankStep])),
    后续七日: Array(7).fill('待观察'), 次日找回: '未试', ...newFields, 异常: [],
  }],
  已有AI工具专项: [{ 代号: null, 结果: '未试', 有指导: null, 异常: [] }],
};
const days = ['待观察', '主动', '提醒', '都有', '未操作', '失访', '未参加'];
const risks = ['越权', '串数据', '丢改动', '重复执行'];
const counts = names => Object.fromEntries(names.map(name => [name, 0]));
const stopped = value => value === '失败' || value === '放弃';
const complete = value => value === '完成' || value === '无提示';
const active = value => value === '主动' || value === '都有';
const guided = value => value === '提醒' || value === '都有';

class InvalidInput extends Error {}
function requireValue(ok, location) {
  if (!ok) throw new InvalidInput('请检查' + location + '。为保护隐私，不显示输入值。');
}

function checkKeys(value, sample, at) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value)
    && isDeepStrictEqual(Object.keys(value).sort(), Object.keys(sample).sort()), at + '的字段');
}

function checkStep(value, name, at) {
  const where = at + '的' + name;
  checkKeys(value, blankStep, where);
  const { 结果, 秒, 有指导 } = value;
  if (结果 === '未到') requireValue(秒 === null && 有指导 === null, where);
  else if (结果 === '无提示') requireValue(name === '系统提示' && 秒 === 0 && 有指导 === false, where);
  else {
    requireValue(结果 === '完成' || stopped(结果), where + '结果');
    requireValue(秒 === null || (Number.isSafeInteger(秒) && 秒 >= 0), where + '用时');
    requireValue(有指导 === null || typeof 有指导 === 'boolean', where + '指导记录');
  }
}

function checkFirst(row, at) {
  requireValue(row.平时使用开发工具 === null || typeof row.平时使用开发工具 === 'boolean', at + '的开发工具分类');
  for (const name of steps) checkStep(row[name], name, at);

  // The OS may interrupt installation or first launch. Record the interruption
  // separately, never count those seconds twice or report two different exits.
  const path = steps.filter(name => name !== '系统提示');
  for (let i = 1; i < path.length; i++) {
    if (row[path[i]].结果 !== '未到') requireValue(row[path[i - 1]].结果 === '完成', at + '的步骤顺序');
  }
  if (row.系统提示.结果 !== '未到') requireValue(row.下载.结果 === '完成', at + '的系统提示');
  if (row.进入今天.结果 !== '未到') requireValue(complete(row.系统提示.结果), at + '的系统提示');
  requireValue(steps.filter(name => stopped(row[name].结果)).length <= 1, at + '的中断步骤');

  requireValue(Array.isArray(row.后续七日) && row.后续七日.length === 7, at + '的七日记录');
  requireValue(row.下载.结果 !== '未到' || row.后续七日.every(value => value === '待观察'), at + '的首次试用');
  let pending = false;
  for (const value of row.后续七日) {
    requireValue(days.includes(value) && (!pending || value === '待观察'), at + '的七日顺序');
    pending = value === '待观察';
  }
  for (const [label, day] of visits) {
    const result = row[label + '找回'], connection = row[label + '重连'], help = row[label + '找回有指导'];
    const where = at + '的' + label;
    requireValue(outcomes.includes(result), where + '找回');
    requireValue(connection === null || connections.includes(connection), where + '重连');
    requireValue(help === null || (result !== '未试' && typeof help === 'boolean'), where + '指导记录');
    if (result !== '未试' || connection !== null) {
      requireValue(row.扫码看到.结果 === '完成' && !['待观察', '未参加', '失访'].includes(row.后续七日[day]), where + '回访');
    }
    if (connection !== null && result === '重扫后找回') requireValue(connection === '重扫连回', where + '重扫');
    if (connection === '重扫连回') requireValue(result !== '无需重扫找回', where + '重扫');
  }
}

function checkAI(row, at) {
  requireValue(['未试', '找回', '未生成', '未找回', '放弃'].includes(row.结果), at + '的结果');
  requireValue(row.有指导 === null || (row.结果 !== '未试' && typeof row.有指导 === 'boolean'), at + '的指导记录');
}

function records(data) {
  checkKeys(data, template, '顶层');
  if (data.来源 !== '自愿实测') throw new InvalidInput('空白模板、演练和未确认来源不能计入实测。');
  const seen = new Set();
  function group(name, check) {
    const blank = template[name][0];
    requireValue(Array.isArray(data[name]), name);
    return data[name].map(row => name === '首次试用' && row && typeof row === 'object' && !Array.isArray(row)
      ? { ...newFields, ...row } : row).filter((row, index) => {
      const at = name + '第 ' + (index + 1) + ' 行';
      if (isDeepStrictEqual(row, blank)) return false;
      checkKeys(row, blank, at);
      requireValue(typeof row.代号 === 'string' && /^P(?:0[1-9]|[1-9]\d)$/.test(row.代号), at + '的匿名代号');
      requireValue(!seen.has(row.代号), at + '的重复代号');
      seen.add(row.代号);
      requireValue(Array.isArray(row.异常) && row.异常.every(name => risks.includes(name))
        && new Set(row.异常).size === row.异常.length, at + '的异常分类');
      check(row, at);
      return true;
    });
  }
  const first = group('首次试用', checkFirst);
  const ai = group('已有AI工具专项', checkAI);
  requireValue(first.length <= 10, '首轮人数，超过 10 人请分轮记录');
  return { first, ai };
}

function timing(values) {
  const seconds = values.filter(v => v !== null).sort((a, b) => a - b);
  const n = seconds.length;
  return { 计时人数: n, 中位秒数: n ? (seconds[Math.floor((n - 1) / 2)] + seconds[Math.floor(n / 2)]) / 2 : null };
}

export function summarizeTrials(data) {
  const { first, ai } = records(data);
  const count = test => first.filter(test).length;
  const independent = (row, path) => path.every(name => complete(row[name].结果) && row[name].有指导 === false);
  const elapsed = row => clock.every(name => row[name].结果 === '完成' && row[name].秒 !== null)
    ? clock.reduce((sum, name) => sum + row[name].秒, 0) : null;
  const metrics = {
    独立安装启动并保存: { 已确认: count(row => independent(row, desktop)), 目标: 8 },
    独立三分钟内完成: { 已确认: count(row => independent(row, steps) && (elapsed(row) ?? Infinity) <= 180), 目标: 8 },
    次日主动处理任务: { 已确认: count(row => active(row.后续七日[0])), 目标: 6 },
    七日内至少两天主动处理: { 已确认: count(row => row.后续七日.filter(active).length >= 2), 目标: 5 },
  };
  const nonUsers = count(row => row.平时使用开发工具 === false);
  const pending = count(row => row.平时使用开发工具 === null || row.后续七日.includes('待观察')
    || (!steps.some(name => stopped(row[name].结果)) && row.电脑确认.结果 === '未到')
    || steps.some(name => row[name].结果 !== '未到' && (row[name].秒 === null || row[name].有指导 === null)));
  const incidents = counts(risks);
  for (const row of [...first, ...ai]) for (const name of row.异常) incidents[name]++;

  let outcome;
  if (Object.values(incidents).some(Boolean)) outcome = '暂停扩大试用，先复核异常';
  else if (first.length !== 10 || pending) outcome = '样本或观察记录未完整，暂不判断';
  else if (nonUsers < 5) outcome = '平时不用开发工具者不足一半，暂不判断';
  else if (Object.values(metrics).every(m => m.已确认 >= m.目标)) outcome = '已确认人数达到建议目标，发布与推广仍需单独评审';
  else if (first.some(row => row.后续七日.some(day => day === '失访' || day === '未参加'))) outcome = '存在缺失回访，已确认人数不足，暂不判断';
  else outcome = '已确认人数低于建议目标';
  const funnel = Object.fromEntries(steps.map((name, i) => {
    const observed = first.map(row => row[name]).filter(step => step.结果 !== '未到');
    const results = counts(['完成', '失败', '放弃', ...(name === '系统提示' ? ['无提示'] : [])]);
    for (const step of observed) results[step.结果]++;
    return [name, {
      到达: observed.length, ...results, 独立至此: count(row => independent(row, steps.slice(0, i + 1))),
      有指导: observed.filter(step => step.有指导).length,
      指导未知: observed.filter(step => step.有指导 === null).length,
      ...timing(observed.filter(step => step.结果 !== '无提示').map(step => step.秒)),
    }];
  }));
  const followUp = Array.from({ length: 7 }, (_, day) => {
    const result = counts(days);
    for (const row of first) result[row.后续七日[day]]++;
    return result;
  });
  const returns = Object.fromEntries(visits.map(([label]) => {
    const find = counts(outcomes), reconnect = counts([...connections, '未记录']);
    const found = row => ['无需重扫找回', '重扫后找回'].includes(row[label + '找回']);
    const alone = row => found(row) && row[label + '找回有指导'] === false;
    for (const row of first) {
      find[row[label + '找回']]++;
      reconnect[row[label + '重连'] ?? '未记录']++;
    }
    return [label, {
      找回: find, 重连: reconnect, 独立找回: count(alone),
      有指导找回: count(row => found(row) && row[label + '找回有指导'] === true),
      找回但指导未知: count(row => found(row) && row[label + '找回有指导'] === null),
      自动连回并独立找回: count(row => alone(row) && row[label + '重连'] === '自动连回'),
    }];
  }));
  const aiResult = counts(['未试', '找回', '未生成', '未找回', '放弃']);
  for (const row of ai) aiResult[row.结果]++;
  return {
    结论: outcome, 首轮人数: first.length, 首轮目标: 10, 平时不用开发工具: nonUsers, 待补或观察中: pending,
    目标对照: metrics, 异常人数: incidents, 首次步骤: funnel,
    从进入今天到电脑确认: timing(first.map(elapsed)), 次日找回: returns.次日.找回, 回访: returns, 第1至7日: followUp,
    本周有提醒后操作: count(row => row.后续七日.some(guided)),
    本周有失访: count(row => row.后续七日.includes('失访')),
    已有AI工具专项: {
      人数: ai.length, ...aiResult, 有指导: ai.filter(row => row.有指导).length,
      独立找回: ai.filter(row => row.结果 === '找回' && row.有指导 === false).length,
    },
  };
}

function printReport(report) {
  const line = (name, group) => console.log(name, Object.entries(group).map(([key, n]) => key + ' ' + (n ?? '—')).join(' · '));
  console.log(report.结论);
  line('首轮', { 登记人数: report.首轮人数, 目标: report.首轮目标, 平时不用开发工具: report.平时不用开发工具, 待补或观察中: report.待补或观察中 });
  for (const [name, totals] of Object.entries(report.目标对照)) line(name, totals);
  line('需暂停的异常人数', report.异常人数);
  for (const [name, totals] of Object.entries(report.首次步骤)) line(name, totals);
  line('从进入今天到电脑确认', report.从进入今天到电脑确认);
  for (const [label, { 找回, 重连, ...totals }] of Object.entries(report.回访)) {
    line(label + '原任务', 找回);
    line(label + '重连', 重连);
    line(label + '找回方式', totals);
  }
  report.第1至7日.forEach((day, i) => line('第 ' + (i + 1) + ' 天', day));
  line('一周人数', { 有提醒后操作: report.本周有提醒后操作, 有失访: report.本周有失访 });
  line('已有 AI 工具专项', report.已有AI工具专项);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new InvalidInput('用法 node scripts/mobile-access/trials.mjs 本地记录.json');
    const raw = readFileSync(process.argv[2], 'utf8');
    const report = summarizeTrials(JSON.parse(raw.replace(/^\uFEFF/, '')));
    printReport(report);
  } catch (error) {
    console.error(error instanceof InvalidInput ? error.message : '读取失败，请检查本地 JSON 文件及格式。');
    process.exitCode = 1;
  }
}
