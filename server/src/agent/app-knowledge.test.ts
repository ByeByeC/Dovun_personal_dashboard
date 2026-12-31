import { describe, expect, it } from 'vitest';
import { appKnowledge } from './app-knowledge.js';

const entry = (id: string) => appKnowledge.find((item) => item.id === id)?.content ?? '';

describe('in-app help matches the single-sidebar navigation behavior', () => {
  it('keeps the user-visible navigation, assistant, plan and settings entries', () => {
    for (const id of ['more', 'assistant', 'plan', 'settings', 'proposals', 'runs', 'focus']) {
      expect(appKnowledge.some((item) => item.id === id), id).toBe(true);
    }
  });

  it('describes the current entries without removed legacy behavior', () => {
    const more = entry('more');
    expect(more).toContain('手机弹层页头左侧有主导航按钮');
    expect(more).toContain('旧「更多」链接回到今天');
    expect(more).toContain('底部没有全局助手按钮');

    const assistant = entry('assistant');
    expect(assistant).toContain('任务单独打开时只显示任务详情');
    expect(assistant).toContain('问 AI');
    expect(assistant).toContain('任务 / AI 助手');
    expect(assistant).toContain('关闭助手页签只关助手');
    expect(assistant).toContain('重复的 AI 助手按钮');
    expect(assistant).toContain('底部抽屉');

    const plan = entry('plan');
    expect(plan).toContain('页内暂存面板');
    expect(plan).toContain('待安排项数和暂存区项数');
    expect(plan).toContain('加入暂存');
    expect(plan).toContain('安排…');
    expect(plan).toContain('保存成功才移出');
    expect(plan).toContain('取消、落点无效或保存失败保留暂存');

    const settings = entry('settings');
    expect(settings).toContain('遮罩只覆盖侧栏以右');
    expect(settings).toContain('侧栏可点击切换设置、回收站和变更');
    expect(settings).toContain('主导航按钮');
    expect(settings).toContain('第一次 Esc 只关助手并回到弹层主导航');

    const runs = entry('runs');
    expect(runs).toContain('入口旁的上下箭头菜单列出最近会话');
    expect(runs).toContain('暂时无法读取最近会话');
    expect(runs).toContain('不列出旧缓存行');
    expect(runs).toContain('不会打开旧缓存会话');
  });

  it('contains no removed feature strings across the manual', () => {
    const all = appKnowledge.map((item) => `${item.title}\n${item.content}`).join('\n');
    for (const legacy of ['右下角的助手按钮', '右下角的浮动助手按钮', '恢复底栏', '更多页', '弹层内的“AI 助手”按钮', '弹层内的「AI 助手」按钮', '底栏已隐藏', '关闭工作侧栏', '最近会话卡']) {
      expect(all, legacy).not.toContain(legacy);
    }
  });
});
