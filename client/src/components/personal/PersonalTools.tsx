import { workspaceKey } from '../../lib/paired-workspace.js';
import { useRef, useState, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { Input } from '@/components/ui/input.js';
import { ApprovalCard } from '@/components/chat/ApprovalCard.js';
import { DecisionLayoutProvider } from '@/components/chat/decision-layout.js';
import { ConversationSheet } from '@/components/chat/ConversationParts.js';
import {
  HarnessProjectPicker,
  type HarnessProject,
} from '@/components/workspace/HarnessProjectPicker.js';
import { harnessNames } from '../../../../server/src/node-agent/harness-protocol.js';
import { contractPost, personalPath, type Turn } from './personal-contract.js';

export type Tool = 'originals' | 'facts' | 'device';
type Fact = {
  id: string;
  sourceSeq: number;
  revision: number;
  content: string;
  work: boolean;
  study: boolean;
};
type PendingTool = { route: string; body: Record<string, unknown>; requestKey: string };
type WorkspaceItem = {
  id: string;
  nodeId: string;
  nodeName: string;
  nodeVersion: string;
  path: string;
  projectName: string;
  harnesses: string[];
};
type WorkspaceGrant = { id: string; nodeName: string; projectName: string; path: string };
type WorkspaceCursor = { nodeId: string; harness: string; cursor: string };
type WorkspaceRead = { nodeId: string; harness: string; cursor: string | null };
type WorkspaceList = {
  items: WorkspaceItem[];
  discoveryPartial: boolean;
  grant: WorkspaceGrant | null;
  more: WorkspaceCursor[];
  readErrors: string[];
};
function harnessLabel(kind: string) {
  return kind in harnessNames ? harnessNames[kind as keyof typeof harnessNames] : kind;
}
async function readWorkspaceProjects(line: string, pending?: WorkspaceRead[]): Promise<WorkspaceList> {
  let reads = pending;
  if (!reads) {
    const list = await api<{ nodes: Array<{ id: string; online: boolean; harnessWorkspace?: boolean; harnesses?: string[]; supportsHarness?: boolean }> }>('/api/v1/harness-sessions');
    reads = list.nodes.filter((node) => node.online && node.harnessWorkspace).flatMap((node) =>
      (node.harnesses ?? (node.supportsHarness ? ['codex'] : [])).map((harness) => ({ nodeId: node.id, harness, cursor: null })));
  }
  const more: WorkspaceCursor[] = [];
  const readErrors: string[] = [];
  for (const read of reads) {
    try {
      const page = await api<{ nextCursor: string | null }>('/api/v1/harness-sessions/native/index', {
        method: 'POST', body: JSON.stringify(read),
      });
      if (page.nextCursor) more.push({ nodeId: read.nodeId, harness: read.harness, cursor: page.nextCursor });
    } catch (error) {
      readErrors.push(String(error instanceof Error ? error.message : error));
      if (read.cursor) more.push({ nodeId: read.nodeId, harness: read.harness, cursor: read.cursor });
    }
  }
  const list = await api<Omit<WorkspaceList, 'more' | 'readErrors'>>('/api/personal/workspace-projects?line=' + line);
  return { ...list, more, readErrors };
}
export function PersonalTools({
  tool,
  line,
  draft,
  sourceSeq,
  close,
  refresh,
  quote,
  returnFocus,
}: {
  tool: Tool;
  line: string;
  draft: string;
  sourceSeq?: number;
  close: () => void;
  refresh: () => void;
  quote: (row: Turn) => void;
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation('chat');
  const p = (key: string) => t('personal.' + key);
  const queryClient = useQueryClient();
  const projectsKey = ['personal', line, 'projects'] as const;
  const [text, setText] = useState(tool === 'facts' ? draft : '');
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [matches, setMatches] = useState<Turn[]>();
  const [nextMatch, setNextMatch] = useState<number | null>(null);
  const [factCursor, setFactCursor] = useState<number>();
  const [fact, setFact] = useState<Fact>();
  const [work, setWork] = useState(false),
    [study, setStudy] = useState(false);
  const [picker, setPicker] = useState(false);
  const [project, setProject] = useState<HarnessProject | null>(null);
  const [deciding, setDeciding] = useState(false);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const inFlight = useRef(false);
  const storageKey = 'dovun.personal.operation:' + line + ':' + tool;
  const [pending, setPending] = useState<PendingTool | null>(() =>
    tool === 'device' ? null : JSON.parse(sessionStorage.getItem(workspaceKey(storageKey)) ?? 'null'),
  );
  const facts = useQuery({
    queryKey: ['personal', line, 'facts', factCursor],
    queryFn: () =>
      api<Fact[]>('/api/personal/facts?line=' + line + (factCursor ? '&before=' + factCursor : '')),
    enabled: tool === 'facts',
  });
  const [versionCursor, setVersionCursor] = useState<number>();
  const versions = useQuery({
    queryKey: ['personal', line, 'versions', fact?.id, versionCursor],
    enabled: !!fact && tool === 'facts',
    queryFn: () =>
      api<Array<{ revision: number; content: string; sourceSeq: number; audiences: string[] }>>(
        '/api/personal/facts/' +
          encodeURIComponent(fact!.id) +
          '/versions?line=' +
          line +
          (versionCursor ? '&before=' + versionCursor : ''),
      ),
  });
  const projects = useQuery({
    queryKey: projectsKey,
    queryFn: () => readWorkspaceProjects(line),
    enabled: tool === 'device',
  });
  const selected = projects.data?.items.find((item) => item.id === project?.id);
  async function loadMoreProjects() {
    if (!projects.data?.more.length) return;
    queryClient.setQueryData(projectsKey, await readWorkspaceProjects(line, projects.data.more));
  }
  async function perform(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  async function submit(route: string, body: Record<string, unknown>) {
    const operation = pending ?? { route, body, requestKey: crypto.randomUUID() };
    if (pending && (route !== pending.route || JSON.stringify(body) !== JSON.stringify(pending.body))) return;
    if (tool !== 'device') sessionStorage.setItem(workspaceKey(storageKey), JSON.stringify(operation));
    setPending(operation);
    try {
      await api(
        personalPath('/' + route, line),
        contractPost({ ...body, requestKey: operation.requestKey }),
      );
      sessionStorage.removeItem(workspaceKey(storageKey));
      setPending(null);
      refresh();
      close();
    } catch (e) {
      if (e instanceof ApiError && e.status && e.status < 500) {
        sessionStorage.removeItem(workspaceKey(storageKey));
        setPending(null);
      }
      throw e;
    }
  }
  async function search(before?: number) {
    const query = new URLSearchParams({ q: text, line });
    if (from) query.set('from', new Date(from + 'T00:00:00').toISOString());
    if (until) {
      const end = new Date(until + 'T00:00:00');
      end.setDate(end.getDate() + 1);
      query.set('until', end.toISOString());
    }
    if (before) query.set('before', String(before));
    const result = await api<{ rows: Turn[]; before: number | null }>('/api/personal/originals?' + query);
    setMatches(result.rows);
    setNextMatch(result.before);
  }
  function memory(action: 'remember' | 'correct' | 'retire') {
    return perform(() =>
      submit('facts', {
        action,
        sourceSeq: action === 'remember' ? sourceSeq : undefined,
        memoryId: fact?.id,
        revision: fact?.revision,
        content: action === 'retire' ? undefined : text,
        audiences: [...(work ? ['work'] : []), ...(study ? ['study'] : [])],
      }),
    );
  }
  return (
    <ConversationSheet title={p(tool)} onClose={close} returnFocus={returnFocus}>
      <div className="grid gap-3 overflow-y-auto px-4 pb-4">
        {pending && (
          <div role="status">
            <p>{String(pending.body.question ?? pending.body.content ?? p(tool))}</p>
            <Button disabled={busy} onClick={() => perform(() => submit(pending.route, pending.body))}>
              {p('retry')}
            </Button>
          </div>
        )}
        {tool === 'originals' && (
          <>
            <Input
              aria-label={p('keyword')}
              placeholder={p('keyword')}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setNextMatch(null);
                setMatches(undefined);
              }}
            />
            <label>
              {p('from')}
              <Input
                type="date"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                  setNextMatch(null);
                }}
              />
            </label>
            <label>
              {p('until')}
              <Input
                type="date"
                value={until}
                onChange={(e) => {
                  setUntil(e.target.value);
                  setNextMatch(null);
                }}
              />
            </label>
            <Button disabled={busy} onClick={() => perform(() => search())}>
              {p('search')}
            </Button>
            {nextMatch && (
              <Button disabled={busy} onClick={() => perform(() => search(nextMatch))}>
                {p('olderMatches')}
              </Button>
            )}
            {matches?.length === 0 && !nextMatch && <p>{p('noResults')}</p>}
            {matches?.map((row) => (
              <Button
                key={row.seq}
                variant="row"
                className="h-auto whitespace-normal text-left"
                onClick={() => quote(row)}
              >
                {row.createdAt.slice(0, 10)} · {row.question.slice(0, 140)}
              </Button>
            ))}
          </>
        )}
        {tool === 'facts' && !pending && (
          <>
            {facts.data?.map((item) => (
              <Button
                key={item.id}
                variant="row"
                onClick={() => {
                  setFact(item);
                  setVersionCursor(undefined);
                  setText(item.content);
                  setWork(Boolean(item.work));
                  setStudy(Boolean(item.study));
                }}
              >
                {item.content}
              </Button>
            ))}
            {facts.data?.length === 40 && (
              <Button onClick={() => setFactCursor(facts.data?.[39].sourceSeq)}>{p('olderFacts')}</Button>
            )}
            {factCursor && <Button onClick={() => setFactCursor(undefined)}>{p('latest')}</Button>}
            {fact &&
              versions.data?.map((v) => (
                <Button
                  key={v.revision}
                  variant="ghost"
                  onClick={() =>
                    perform(async () =>
                      quote(await api<Turn>('/api/personal/originals/' + v.sourceSeq + '?line=' + line)),
                    )
                  }
                >
                  {p('source')} · v{v.revision} · {v.content.slice(0, 48)}
                </Button>
              ))}
            {versions.data?.length === 20 && (
              <Button onClick={() => setVersionCursor(versions.data?.[19].revision)}>
                {p('olderVersions')}
              </Button>
            )}
            <Input
              aria-label={p('fact')}
              placeholder={p('fact')}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <label>
              <Checkbox checked={work} onChange={(e) => setWork(e.target.checked)} /> {p('shareWork')}
            </label>
            <label>
              <Checkbox checked={study} onChange={(e) => setStudy(e.target.checked)} /> {p('shareStudy')}
            </label>
            <Button disabled={busy || !text.trim()} onClick={() => memory(fact ? 'correct' : 'remember')}>
              {p(fact ? 'correct' : 'remember')}
            </Button>
            {fact && (
              <Button variant="ghost" disabled={busy} onClick={() => memory('retire')}>
                {p('retire')}
              </Button>
            )}
          </>
        )}
        {tool === 'device' && !pending && (
          <>
            {projects.data && <p className="text-sm text-muted-foreground">{p('recentProjects')}</p>}
            {projects.data?.discoveryPartial && <p role="status">{p('discoveryIncomplete')}</p>}
            {projects.data && !projects.data.items.length && <p>{p('noReportedProject')}</p>}
            {projects.data?.grant && (
              <div className="grid gap-1">
                <p className="break-all text-xs text-muted-foreground">{projects.data.grant.nodeName} · {projects.data.grant.projectName}</p>
                <p className="break-all text-xs text-muted-foreground">{projects.data.grant.path}</p>
                <Button variant="outline" disabled={busy} onClick={() => perform(async () => {
                  await api(personalPath('/workspace-grants/revoke', line), contractPost({}));
                  setDeciding(false);
                  await projects.refetch();
                })}>{p('revokeGrant')}</Button>
              </div>
            )}
            <Button variant="outline" onClick={() => setPicker(true)}>
              {project ? project.computerName + ' · ' + project.projectName : p('chooseProject')}
            </Button>
            <HarnessProjectPicker
              open={picker}
              onOpenChange={setPicker}
              onChange={(next) => { setProject(next); setDeciding(false); }}
              value={project?.id}
              allowAll={false}
              loading={projects.isLoading || projects.isFetching || busy}
              error={projects.error?.message ?? (projects.data?.readErrors.length ? projects.data.readErrors.join(' ') : undefined)}
              onRetry={() => { void projects.refetch(); }}
              hasMore={Boolean(projects.data?.more.length)}
              onLoadMore={() => perform(loadMoreProjects)}
              projects={(projects.data?.items ?? []).map((item) => ({
                id: item.id,
                nodeId: item.nodeId,
                path: item.path,
                projectName: item.projectName,
                computerName: item.nodeName,
              }))}
            />
            {project && <p className="break-all text-xs text-muted-foreground">{project.path}</p>}
            {selected && !deciding && (
              <Button disabled={busy} onClick={() => setDeciding(true)}>
                {p('authorizeWorkspace')}
              </Button>
            )}
            {selected && deciding && (
              <DecisionLayoutProvider value>
                <ApprovalCard
                  title={p('authorizeWorkspace')}
                  summary={(
                    <dl className="mt-2 flex flex-col gap-1">
                      {([
                        [p('deviceLabel'), selected.nodeName],
                        [p('projectLabel'), selected.projectName],
                        [p('pathLabel'), selected.path],
                        [p('harnessLabel'), selected.harnesses.map(harnessLabel).join(p('listSeparator'))],
                        [p('executorVersion'), selected.nodeVersion || '—'],
                      ] as const).map(([label, value]) => (
                        <div key={label} className="flex items-baseline gap-2 text-[11px]">
                          <dt className="shrink-0 text-muted-foreground">{label}</dt>
                          <dd className="min-w-0 break-all">{value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  approval={{
                    approvalId: selected.id,
                    status: 'pending',
                    toolName: 'execute_workspace_grant',
                    arguments: {
                      [p('deviceLabel')]: selected.nodeName,
                      [p('projectLabel')]: selected.projectName,
                      [p('pathLabel')]: selected.path,
                      [p('harnessLabel')]: selected.harnesses.map(harnessLabel).join(p('listSeparator')),
                      [p('executorVersion')]: selected.nodeVersion || '—',
                    },
                  }}
                  pending={busy}
                  onApprove={() => perform(() => submit('workspace-grants', {
                    nodeId: selected.nodeId, path: selected.path, harnesses: selected.harnesses,
                  }))}
                  onReject={() => setDeciding(false)}
                />
              </DecisionLayoutProvider>
            )}
          </>
        )}
        {(error || facts.error || projects.error || versions.error) && (
          <p role="alert">{error || String(facts.error ?? projects.error ?? versions.error)}</p>
        )}
      </div>
    </ConversationSheet>
  );
}
