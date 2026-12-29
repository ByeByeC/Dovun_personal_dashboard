// This page can lose its task screen during reauthentication. Keep only
// unfinished titles and navigation, never a task snapshot or a grant.
type State = { selected: string; titles: ReadonlyMap<string, string>; saving: boolean; section?: 'tasks' | 'sessions' };

class TaskDrafts {
  private state: State = { selected: '', titles: new Map(), saving: false };
  private listeners = new Set<() => void>();
  constructor(readonly scopeId: string) {}

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(change: Partial<State>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach(notify => notify());
  }

  select(selected: string) { this.update({ selected }); }
  navigate(section: 'tasks' | 'sessions') { this.update({ section }); }

  edit(list: string, title: string) {
    if (this.state.saving) return;
    const titles = new Map(this.state.titles);
    if (title) titles.set(list, title);
    else titles.delete(list);
    this.update({ titles, selected: list });
  }

  async add(list: string, save: (title: string) => Promise<unknown>) {
    const title = this.state.titles.get(list)?.trim();
    if (!title || this.state.saving) return;
    this.update({ saving: true });
    try {
      await save(title);
      const titles = new Map(this.state.titles);
      titles.delete(list);
      this.update({ titles, saving: false });
    } catch (error) {
      this.update({ saving: false });
      throw error;
    }
  }
}

// One slot per page. The verified replica generation rotates on access changes.
export function pageDrafts() {
  let current: TaskDrafts | undefined;
  return (scopeId: string) => {
    if (current?.scopeId !== scopeId) current = new TaskDrafts(scopeId);
    return current;
  };
}
export type { TaskDrafts };
