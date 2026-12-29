// One anonymous batch per network condition. No sockets, storage or raw WebRTC logs.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const steps = ['首读', '原授权重开', '自动恢复', '人工重试'];
const paths = ['直连', '中继', '未知'];
const stages = ['网页加载', '登记', '房间', '协商', '转发', '确认', '读取', '恢复', '未知'];
const conditions = ['同网', '蜂窝到宽带', '限制UDP', '强制中继', '切网', '协调中断', '拒绝转发', '配额耗尽', '睡眠唤醒'];
const phones = ['iPhone Safari', '安卓 Chrome'];

function check(ok) {
  if (!ok) throw new Error('Invalid measurement');
}
function fields(row, names) {
  check(row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).length === names.length && names.every(name => Object.hasOwn(row, name)));
}
function count(n) {
  check(Number.isSafeInteger(n) && n >= 0);
  return n;
}

function timing(attempts, forced) {
  const 路径 = { 直连: 0, 中继: 0, 未知: 0 };
  const 失败 = {};
  const samples = [];
  for (const event of attempts) {
    if (event.失败 === null) {
      samples.push(count(event.毫秒));
      路径[event.路径]++;
    } else {
      check(event.毫秒 === null && stages.includes(event.失败));
      失败[event.失败] = (失败[event.失败] ?? 0) + 1;
    }
  }
  samples.sort((a, b) => a - b);
  const n = samples.length;
  const lower = samples[Math.floor((n - 1) / 2)], upper = samples[Math.floor(n / 2)];
  return {
    尝试: attempts.length, 成功: n, 成功率: attempts.length ? n / attempts.length : null,
    ...(forced && { 核实中继比例: attempts.length ? 路径.中继 / attempts.length : null }),
    中位毫秒: n ? lower + (upper - lower) / 2 : null,
    P95毫秒: n ? samples[Math.ceil(n * 0.95) - 1] : null, 路径, 失败,
  };
}

export function summarizeMeters(readings, pipeConnections = new Set()) {
  let sent = 0, received = 0, unknown = 0, missing = 0, unreadable = 0;
  for (const [index, 读数] of readings.entries()) {
    // The UI displays totals for the entire connection. Never multiply by retries.
    if (读数 === null) { missing++; continue; }
    if (pipeConnections.has(index)) {
      // A failed read might have sent its greeting without receiving a reply.
      // The caller separately requires traffic in both directions for success.
      fields(读数, ['发送', '接收']);
      check(count(读数.发送) + count(读数.接收) > 0);
      sent = count(sent + 读数.发送);
      received = count(received + 读数.接收);
      continue;
    }
    fields(读数, ['采样', '发送', '接收', '未分类', '读取失败']);
    check(count(读数.读取失败) <= count(读数.采样));
    unreadable = count(unreadable + 读数.读取失败);
    // Transport bytes may be visible even if no candidate pair was selected.
    unknown = count(unknown + count(读数.未分类));
    if (读数.采样 === 读数.读取失败) {
      check(读数.发送 === 0 && 读数.接收 === 0 && (读数.采样 > 0 || 读数.未分类 === 0));
      missing++;
      continue;
    }
    sent = count(sent + count(读数.发送));
    received = count(received + count(读数.接收));
  }
  const measured = readings.length - missing;
  return {
    有读数: measured, 缺读数: missing, 读取失败: unreadable,
    中继发送: measured ? sent : null, 中继接收: measured ? received : null,
    未分类: measured || unknown ? unknown : null,
  };
}

export function summarizeNetwork(batch) {
  const tagged = Object.hasOwn(batch ?? {}, '转发方式');
  fields(batch, ['设备', '场景', '连接', '转发端出站字节', '同口径账单字节', ...(tagged ? ['转发方式'] : [])]);
  if (tagged) check(['WSS', 'TURN'].includes(batch.转发方式));
  const { 设备, 场景, 连接, 转发端出站字节, 同口径账单字节 } = batch;
  check((设备 === '同机演练' || phones.includes(设备)) && conditions.includes(场景));
  check(Array.isArray(连接) && 连接.length > 0);
  const events = [];
  const pipeConnections = new Set();
  for (const [index, item] of 连接.entries()) {
    fields(item, ['尝试', '读数']);
    const { 尝试 } = item;
    check(Array.isArray(尝试) && 尝试.length > 0);
    for (const event of 尝试) {
      fields(event, ['步骤', '路径', '毫秒', '失败']);
      check(steps.includes(event.步骤) && paths.includes(event.路径));
      events.push(event);
    }
    if (batch.转发方式 === 'WSS') {
      // The pipe can finish its handshake and transfer data even if the
      // task read fails. Keep the measured bytes without inventing a success.
      if (尝试.some(event => event.路径 === '中继')) {
        // Moving between a peer and a pipe necessarily creates a new connection.
        check(尝试.every(event => event.路径 === '中继' || (event.路径 === '未知' && event.失败 !== null)));
        if (item.读数 !== null && 尝试.some(event => event.失败 === null)) {
          check(item.读数.发送 > 0 && item.读数.接收 > 0);
        }
        pipeConnections.add(index);
      } else if (item.读数 !== null) {
        check(item.读数.发送 === 0 && item.读数.接收 === 0);
      }
    }
  }
  const totals = summarizeMeters(连接.map(item => item.读数), pipeConnections);
  if (转发端出站字节 !== null) count(转发端出站字节);
  if (同口径账单字节 !== null) count(同口径账单字节);
  return {
    设备, 场景, ...(tagged && { 转发方式: batch.转发方式 }),
    ...Object.fromEntries(steps.map(step => [step, timing(events.filter(e => e.步骤 === step), 场景 === '强制中继')])),
    浏览器: {
      ...totals, 观测有缺口: totals.缺读数 > 0 || totals.读取失败 > 0 ||
        totals.未分类 > 0 || events.some(e => e.路径 === '未知'),
    },
    对账: { 转发端出站字节, 同口径账单字节, 账单减出站:
      转发端出站字节 === null || 同口径账单字节 === null ? null : 同口径账单字节 - 转发端出站字节 },
  };
}

// One input batch per environment. Never pool times from different carriers,
// projects or versions, and never use a local rehearsal to fill a device cell.
export function summarizeMatrix(batches) {
  check(Array.isArray(batches));
  const rows = phones.flatMap(设备 => conditions.slice(0, 5).map(场景 => ({ 设备, 场景, 批次: [] })));
  const extra = [];
  let local = 0;
  for (const [i, batch] of batches.entries()) {
    const report = summarizeNetwork(batch);
    if (report.设备 === '同机演练') { local++; continue; }
    const row = rows.find(r => r.设备 === report.设备 && r.场景 === report.场景);
    const summary = { 输入序号: i + 1, ...report };
    if (!row) { extra.push(summary); continue; }
    const gaps = [];
    const { 首读, 原授权重开, 自动恢复, 人工重试, 浏览器, 对账 } = report;
    if (!首读.尝试) gaps.push('未记录首读');
    else if (!首读.成功) gaps.push('首读均未成功');
    if (report.场景 === '同网') {
      if (!首读.路径.直连) gaps.push('未确认同网直连');
      if (!原授权重开.成功) gaps.push('未确认原授权重开');
    }
    if (report.场景 === '强制中继') {
      if (!report.转发方式) gaps.push('缺转发方式');
      if (!首读.路径.中继) gaps.push('未确认中继首读');
      if (!(浏览器.中继发送 > 0 || 浏览器.中继接收 > 0)) gaps.push('未测到中继流量');
    }
    if (report.场景 === '切网' && !自动恢复.成功) {
      gaps.push(人工重试.成功 ? '仅人工重试成功' : '未确认切网后自动恢复');
    }
    if (浏览器.观测有缺口) gaps.push('路径或字节观测不完整');
    if (steps.some(step => report[step].路径.中继) && 对账.转发端出站字节 === null) gaps.push('缺转发端出站读数');
    row.批次.push({ ...summary, 需复核: gaps });
  }
  return { 同机演练批次: local, 未记录组合: rows.filter(row => !row.批次.length).length,
    真机网络: rows, 其他故障试验: extra };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const matrix = process.argv.length === 3 && process.argv[2] === '--matrix';
    check(process.argv.length === 2 || matrix);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      check(bytes <= 256 * 1024);
      chunks.push(chunk);
    }
    const batch = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
    console.log(JSON.stringify(matrix ? summarizeMatrix(batch) : summarizeNetwork(batch), null, 2));
  } catch {
    console.error('无法汇总。请从标准输入传入一组匿名数据，或用 --matrix 传入批次数组，最多 256 KiB。');
    process.exitCode = 1;
  }
}
