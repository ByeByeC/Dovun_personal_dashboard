import { dispatchIntentText, hasExplicitDispatchIntent } from '../application/dispatch-intent.js';

// These are durable Dovun identities. A Harness is an executor, never a memory audience.
export const specialists = [
  { id: 'personal', capabilities: ['conversation', 'facts', 'schedule', 'authorized_read'], description: '我可以记住个人偏好、安排提醒，并在已授权的工作区里交办。' },
  { id: 'work', capabilities: ['task', 'material', 'delegate'], description: '工作助手管理清单和资料，可以说「添加任务：归还图书」或「保存资料：读书会纪要」，也能把工作交给执行者。' },
  { id: 'study', capabilities: ['study'], description: '学习助手负责学习主题。' },
] as const;

type Capability = typeof specialists[number]['capabilities'][number];
export function specialistFor(capability: Capability) {
  const owners = specialists.filter(role => role.capabilities.some(value => value === capability));
  if (owners.length !== 1) throw new Error('Expected one assistant for ' + capability);
  return owners[0].id;
}

export function personalRecord(question: string) {
  const task = /^(?:请)?(?:添加|新建|创建)任务[：:]([^\n]{1,120})$/u.exec(question)?.[1].trim();
  if (task) return { kind: 'task.create', input: { title: task, topicId: null } };
  const content = /^(?:请)?保存资料[：:]([\s\S]{1,6000})$/u.exec(question)?.[1].trim();
  if (content) return { kind: 'material.create', input: { title: [...content.split('\n')[0]].slice(0, 60).join(''), kind: 'text', content, topicId: null } };
}

export function personalRoute(question: string) {
  if (personalRecord(question)) return 'record';
  if (/^(?:你能做什么|有哪些助手|谁能帮我|助手分工)[？?。]?$/.test(question)) return 'directory';
  if (!hasExplicitDispatchIntent(question)) return 'chat';
  // A named continuation needs the original work-chat session proof, not a new worker.
  if (/(?:继续|续接|恢复|沿用).{0,10}(?:会话|线程)|\b(?:resume|continue|reuse)\b.{0,24}\b(?:session|thread)\b/i.test(dispatchIntentText(question))) return 'resume';
  return 'delegate';
}

export const personalGuidance = {
  record: '工作助手只保存你确认的内容，不会转发其他消息。',
  directory: specialists.map(role => role.description).join('') + '要交办工作，可以说“请让 Codex 整理项目说明”。我会先给你看发送内容和目标。',
  resume: '如需续接指定线程，请在原工作聊天核对会话后继续。这里没有创建新会话。',
  delegate: '这件事由工作助手跟进。执行者只会收到你确认的交代。',
} as const;
