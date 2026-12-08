import type { RichBlock } from '../../../server/src/domain/document-content.js';

/**
 * Document bindings are optional SVG attributes already stored on learning_figures.svg.
 * The static SVG policy keeps data-* attributes; this module only validates them at read time.
 * There is no new column, table, or migration. Nodes without an explicit declaration stay unbound.
 * Titles, identical names, and body text are never used as a link.
 */
const ID = /^[a-zA-Z0-9_-]{1,128}$/;

export type FigureSource =
  | { nodeId: string; state: 'bound'; resourceId: string; revision: number | null; blockId: string | null }
  | { nodeId: string; state: 'invalid'; reason: 'malformed' | 'conflict' };

export type ResourcePin = { resourceId: string; revision: number | null };

export type ReadingPlacement =
  | { kind: 'unavailable'; reason: 'forbidden' | 'unavailable' }
  | { kind: 'unsupported' }
  | { kind: 'start'; expired: boolean }
  | { kind: 'paragraph'; blockId: string };

type Attempt = {
  nodeId: string;
  resourceId: string;
  revision: number | null;
  blockId: string | null;
  malformed: boolean;
};

function decode(value: string) {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
    if (body === 'amp') return '&';
    if (body === 'lt') return '<';
    if (body === 'gt') return '>';
    if (body === 'quot') return '"';
    if (body === 'apos') return "'";
    const code = body.startsWith('#x') ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

/** First occurrence of each attribute name wins. Values are decoded before validation. */
function readAttributes(raw: string) {
  const found = new Map<string, string>();
  const attrRe = /([^\s"'=<>`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw))) {
    const name = match[1].toLowerCase();
    if (found.has(name)) continue;
    found.set(name, decode(match[2] ?? match[3] ?? match[4] ?? ''));
  }
  return found;
}

function revisionOf(raw: string | undefined): number | null | 'bad' {
  if (raw === undefined) return null;
  if (!/^[0-9]+$/.test(raw)) return 'bad';
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return 'bad';
  return value;
}

/** Comments and CDATA are removed so example markup cannot become a binding. */
export function parseFigureSources(svg: string): Attempt[] {
  const clean = svg.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const attempts: Attempt[] = [];
  const tagRe = /<([A-Za-z][\w:.-]*)([^>]*)>/g;
  let tag: RegExpExecArray | null;
  while ((tag = tagRe.exec(clean))) {
    const attrs = readAttributes(tag[2]);
    const nodeId = attrs.get('data-node-id');
    if (!nodeId || !ID.test(nodeId)) continue;
    const declared = attrs.has('data-source-resource') || attrs.has('data-source-revision') || attrs.has('data-source-block');
    if (!declared) continue;
    const resourceId = attrs.get('data-source-resource') ?? '';
    const revision = revisionOf(attrs.has('data-source-revision') ? attrs.get('data-source-revision') ?? '' : undefined);
    const blockRaw = attrs.has('data-source-block') ? attrs.get('data-source-block') ?? '' : undefined;
    const blockId = blockRaw === undefined ? null : ID.test(blockRaw) ? blockRaw : null;
    const malformed = !ID.test(resourceId) || revision === 'bad' || (blockRaw !== undefined && blockId === null);
    attempts.push({ nodeId, resourceId, revision: revision === 'bad' ? null : revision, blockId, malformed });
  }
  return attempts;
}

/** Live knowledge points only. Unknown ids and unbound points are omitted, never inferred. */
export function sourcesForLive(svg: string, liveNodeIds: ReadonlySet<string>): FigureSource[] {
  const grouped = new Map<string, Attempt[]>();
  for (const attempt of parseFigureSources(svg)) {
    if (!liveNodeIds.has(attempt.nodeId)) continue;
    const list = grouped.get(attempt.nodeId) ?? [];
    list.push(attempt);
    grouped.set(attempt.nodeId, list);
  }
  const sources: FigureSource[] = [];
  for (const [nodeId, list] of grouped) {
    if (list.some(item => item.malformed)) {
      sources.push({ nodeId, state: 'invalid', reason: 'malformed' });
      continue;
    }
    const signatures = new Set(list.map(item => `${item.resourceId}\0${item.revision ?? ''}\0${item.blockId ?? ''}`));
    if (signatures.size !== 1) {
      sources.push({ nodeId, state: 'invalid', reason: 'conflict' });
      continue;
    }
    const item = list[0];
    sources.push({ nodeId, state: 'bound', resourceId: item.resourceId, revision: item.revision, blockId: item.blockId });
  }
  return sources;
}

/** Bound resources in figure order. Invalid nodes add nothing. The first revision for a resource wins. */
export function resourcePins(sources: readonly FigureSource[]): ResourcePin[] {
  const pins: ResourcePin[] = [];
  for (const source of sources) {
    if (source.state !== 'bound' || pins.some(pin => pin.resourceId === source.resourceId)) continue;
    pins.push({ resourceId: source.resourceId, revision: source.revision });
  }
  return pins;
}

export function readableFormat(format: string, supported?: boolean) {
  if (supported === false) return false;
  return format === 'richdoc-v1' || format === 'markdown' || format === 'text';
}

export function findBlock(blocks: readonly RichBlock[] | undefined, id: string): RichBlock | null {
  if (!blocks) return null;
  for (const block of blocks) {
    if (block.id === id) return block;
    const nested = findBlock(block.children, id);
    if (nested) return nested;
  }
  return null;
}

export function resolveReadingTarget(input: {
  blockId: string | null;
  format: string;
  supported?: boolean;
  blocks?: readonly RichBlock[];
  availability?: 'forbidden' | 'unavailable';
}): ReadingPlacement {
  if (input.availability) return { kind: 'unavailable', reason: input.availability };
  if (!readableFormat(input.format, input.supported)) return { kind: 'unsupported' };
  if (!input.blockId) return { kind: 'start', expired: false };
  if (input.format !== 'richdoc-v1') return { kind: 'start', expired: true };
  const block = findBlock(input.blocks, input.blockId);
  if (block?.kind === 'paragraph') return { kind: 'paragraph', blockId: block.id };
  return { kind: 'start', expired: true };
}
