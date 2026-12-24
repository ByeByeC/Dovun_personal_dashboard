type BindingIdentity = { mode: 'local' | 'server'; bound: boolean; workspaceId: string | null };
export type WorkspaceReadDenial = 'permission' | 'unavailable';

type WorkspaceReadBoundary = {
  generation: number;
  binding: BindingIdentity | null;
  changing: number;
  denial: WorkspaceReadDenial | null;
};

const initial: WorkspaceReadBoundary = { generation: 0, binding: null, changing: 0, denial: null };

export function createWorkspaceReadBoundary() {
  let current = initial;
  const listeners = new Set<() => void>();
  const publish = (next: WorkspaceReadBoundary) => {
    current = next;
    for (const listener of listeners) listener();
  };

  return {
    get: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    invalidate() {
      publish({ ...current, generation: current.generation + 1, binding: null, denial: null });
    },
    beginBindingChange() {
      publish({ ...current, generation: current.generation + 1, changing: current.changing + 1, binding: null, denial: null });
      return () => publish({ ...current, generation: current.generation + 1, changing: current.changing - 1, binding: null, denial: null });
    },
    observeStatus(generation: number, raw: unknown) {
      if (generation !== current.generation || current.changing || !raw || typeof raw !== 'object') return;
      const { mode, bound, workspaceId } = raw as Partial<BindingIdentity>;
      if ((mode !== 'local' && mode !== 'server') || typeof bound !== 'boolean') return;
      const binding = { mode, bound, workspaceId: typeof workspaceId === 'string' ? workspaceId : null };
      const prior = current.binding;
      if (prior?.mode === binding.mode && prior.bound === binding.bound && prior.workspaceId === binding.workspaceId) return;
      publish({
        ...current,
        binding,
        generation: prior ? current.generation + 1 : current.generation,
        denial: prior ? null : current.denial,
      });
    },
    deny(generation: number, denial: WorkspaceReadDenial) {
      if (generation !== current.generation || current.changing || current.denial === denial) return;
      publish({ ...current, generation: current.generation + 1, denial });
    },
  };
}

export const workspaceReadBoundary = createWorkspaceReadBoundary();

/** A bound desktop's own server forwards a work write only when the client names the bound workspace. */
export function boundWorkspaceHeaders(): Record<string, string> {
  const { binding } = workspaceReadBoundary.get();
  return binding?.bound && binding.workspaceId ? { 'X-Dovun-Workspace-Id': binding.workspaceId } : {};
}
