import { dispatchIntentText, hasExplicitDispatchIntent } from '../application/dispatch-intent.js';

// These are durable Dovun identities. A Harness is an executor, never a memory audience.
export const specialists = [
  { id: 'personal', capabilities: ['conversation', 'facts', 'schedule', 'authorized_read'] },
  { id: 'work', capabilities: ['task', 'material', 'delegate'] },
  { id: 'study', capabilities: ['study'] },
] as const;

export function personalRoute(question: string) {
  if (/^(?:你能做什么|有哪些助手|谁能帮我|助手分工)[？?。]?$/.test(question)) return 'directory';
  if (!hasExplicitDispatchIntent(question)) return 'chat';
  // A named continuation needs the original work-chat session proof, not a new worker.
  if (/(?:继续|续接|恢复|沿用).{0,10}(?:会话|线程)|\b(?:resume|continue|reuse)\b.{0,24}\b(?:session|thread)\b/i.test(dispatchIntentText(question))) return 'resume';
  return 'delegate';
}

export const personalGuidance = {
  directory: '我可以记住个人偏好、安排提醒、按授权读取资料。工作助手管理清单和资料，也能把工作交给执行者。学习助手负责学习主题。要交办工作，可以说“请让 Codex 整理项目说明”。我会先给你看发送内容和目标。',
  resume: '如需续接指定线程，请在原工作聊天核对会话后继续。这里没有创建新会话。',
  delegate: '我会请工作助手跟进。请先核对交代和执行位置，只有你确认的内容会交给执行者。',
} as const;
