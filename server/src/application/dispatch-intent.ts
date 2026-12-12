import { harnessKind } from '../node-agent/harness-protocol.js';

// Read only the saved user turn. A single pair of presentation quotes may wrap
// an entire request. Never splice quoted examples or code into a directive.
export function dispatchIntentText(value: string) {
  const raw = value.trim();
  const wrapped = /^(?:“([^“”\n]+)”|"([^"\n]+)")$/.exec(raw);
  const body = wrapped?.[1] ?? wrapped?.[2] ?? raw;
  return body
    .replace(/(?:```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/g, ' ')
    .replace(/`[^`]*(?:`|$)/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/“[^”]*(?:”|$)|"[^"]*(?:"|$)|「[^」]*」|『[^』]*』|‘[^’]*’|'[^']*'/g, ' ')
    .trim();
}

const target = `(?:${harnessKind.options.join('|')}|harness|电脑|本机|执行端|机器)(?![a-z0-9_-])`;
const handoff = new RegExp(`(?:交给|派给|派发(?:给|到)?|发给|发到|放到).{0,40}${target}`, 'i');
const action = /执行|跑|做|处理|完成|开工|梳理|整理|检查|分析|审查|修复|实现|修改|开发|测试|写|查看|看看|总结|新建|继续|续接|恢复|沿用/;
const addressed = new RegExp(`^${target}\\s*(?:请|帮我|给我|直接).{0,40}(?:${action.source})`, 'i');
const command = new RegExp(`(?:让|用|在|到)\\s*${target}.{0,80}(?:${action.source})`, 'i');

export function hasExplicitDispatchIntent(value: string) {
  const text = dispatchIntentText(value);
  if (!text || /不要|不用|别|先不|暂不|不需要|取消派发|请确认|要不要|需不需要/.test(text)) return false;
  if (/聊聊|讨论|怎么|如何|是否|能不能|可不可以|该不该|想知道|问问|请问|介绍一下|[?？]|[吗么][。.!！]?$/.test(text)) return false;
  if (/转述|引用|这句|举例|例子|例句|示例|比如|例如|(?:说|写)[过道：:]|听说|提到|已经|(?:执行|处理|派发|跑)(?:完了|过|了|失败|成功)|正在|建议|原话|写着/.test(text)) return false;

  // A report containing a command is not itself a command. Allow an explicit
  // task followed by its execution instruction (e.g. a project and Harness).
  const request = text.replace(/^(?:请|麻烦|帮我|给我|直接|现在|立刻|马上|就|先|\s)+/, '');
  if (/^在电脑\s+\S+\s+的位置\s+\S+\s+用\s+\S+\s+跑[，,]?$/.test(request)) return false;
  const directive = /^(?:把|将|交给|派给|派发|发给|发到|放到|让|用|使用|在|到|完成|处理|执行)/.test(request)
    || /\s在\s+[^，。\n]+\s+用\s+\w+\s+执行$/.test(request);
  return addressed.test(request) || (directive && (handoff.test(request) || command.test(request)));
}
