import { describe, expect, it } from 'vitest';
import type { RichBlock } from '../../../server/src/domain/document-content.js';
import { readableFormat, resolveReadingTarget, resourcePins, sourcesForLive } from './reading-sources.js';

const svg = `
<svg>
  <!-- <g data-node-id="ghost" data-source-resource="ghost-doc"></g> -->
  <![CDATA[ <g data-node-id="cdata" data-source-resource="cdata-doc"></g> ]]>
  <g data-node-id="ledger" data-source-resource="doc-a" data-source-resource="other"></g>
  <g data-node-id="ensemble"></g>
  <g data-node-id="named-like-doc"><title>named-like-doc</title></g>
  <g data-node-id="quorum" data-source-resource="doc-a" data-source-block="p-ack"></g>
  <g data-node-id="quorum" data-source-resource="doc-a" data-source-block="p-ack"></g>
  <g data-node-id="bad" data-source-resource="doc a"></g>
  <g data-node-id="zero" data-source-resource="doc-a" data-source-revision="0"></g>
  <g data-node-id="clash" data-source-resource="doc-a"></g>
  <g data-node-id="clash" data-source-resource="doc-b"></g>
  <g data-node-id="recovery" data-source-resource="doc-b" data-source-revision="4" data-source-block="p-land"></g>
  <g data-node-id="stranger" data-source-resource="doc-c" data-source-block="p-other"></g>
</svg>`;

const live = new Set(['ledger', 'ensemble', 'named-like-doc', 'quorum', 'bad', 'zero', 'clash', 'recovery']);

const blocks: RichBlock[] = [
  { id: 'h1', kind: 'heading', level: 1, text: [{ text: 'Heading' }] },
  { id: 'p-ack', kind: 'paragraph', text: [{ text: 'ack' }] },
  { id: 'fence', kind: 'codeBlock', language: 'mermaid', text: [{ text: '## fake' }] },
  { id: 'list', kind: 'bulletList', children: [{ id: 'item', kind: 'listItem', children: [{ id: 'nested', kind: 'paragraph', text: [{ text: 'in' }] }] }] },
];

describe('figure source declarations', () => {
  const sources = sourcesForLive(svg, live);

  it('keeps explicit bindings and drops comments, unknown nodes, and title lookalikes', () => {
    expect(sources.map(source => source.nodeId)).toEqual(['ledger', 'quorum', 'bad', 'zero', 'clash', 'recovery']);
    expect(sources.find(source => source.nodeId === 'ledger')).toEqual({ nodeId: 'ledger', state: 'bound', resourceId: 'doc-a', revision: null, blockId: null });
    expect(sources.find(source => source.nodeId === 'quorum')).toEqual({ nodeId: 'quorum', state: 'bound', resourceId: 'doc-a', revision: null, blockId: 'p-ack' });
    expect(sources.find(source => source.nodeId === 'recovery')).toEqual({ nodeId: 'recovery', state: 'bound', resourceId: 'doc-b', revision: 4, blockId: 'p-land' });
    expect(sources.find(source => source.nodeId === 'bad')).toMatchObject({ state: 'invalid', reason: 'malformed' });
    expect(sources.find(source => source.nodeId === 'zero')).toMatchObject({ state: 'invalid', reason: 'malformed' });
    expect(sources.find(source => source.nodeId === 'clash')).toMatchObject({ state: 'invalid', reason: 'conflict' });
    expect(resourcePins(sources)).toEqual([{ resourceId: 'doc-a', revision: null }, { resourceId: 'doc-b', revision: 4 }]);
  });

  it('does not invent a document from a title or an unbound point', () => {
    expect(sources.some(source => source.nodeId === 'named-like-doc' || source.nodeId === 'ensemble')).toBe(false);
    expect(resourcePins(sources).map(pin => pin.resourceId)).not.toContain('named-like-doc');
  });
});

describe('reading targets', () => {
  it('opens a real paragraph, the article start, or an explicit failure', () => {
    expect(resolveReadingTarget({ blockId: 'p-ack', format: 'richdoc-v1', blocks })).toEqual({ kind: 'paragraph', blockId: 'p-ack' });
    expect(resolveReadingTarget({ blockId: 'nested', format: 'richdoc-v1', blocks })).toEqual({ kind: 'paragraph', blockId: 'nested' });
    expect(resolveReadingTarget({ blockId: null, format: 'richdoc-v1', blocks })).toEqual({ kind: 'start', expired: false });
    expect(resolveReadingTarget({ blockId: 'missing', format: 'richdoc-v1', blocks })).toEqual({ kind: 'start', expired: true });
    expect(resolveReadingTarget({ blockId: 'h1', format: 'richdoc-v1', blocks })).toEqual({ kind: 'start', expired: true });
    expect(resolveReadingTarget({ blockId: 'fence', format: 'richdoc-v1', blocks })).toEqual({ kind: 'start', expired: true });
    expect(resolveReadingTarget({ blockId: 'p-ack', format: 'markdown' })).toEqual({ kind: 'start', expired: true });
    expect(resolveReadingTarget({ blockId: null, format: 'text' })).toEqual({ kind: 'start', expired: false });
    expect(resolveReadingTarget({ blockId: null, format: 'binary' })).toEqual({ kind: 'unsupported' });
    expect(resolveReadingTarget({ blockId: null, format: 'markdown', supported: false })).toEqual({ kind: 'unsupported' });
    expect(readableFormat('markdown', false)).toBe(false);
    expect(resolveReadingTarget({ blockId: 'p-ack', format: 'richdoc-v1', blocks, availability: 'forbidden' })).toEqual({ kind: 'unavailable', reason: 'forbidden' });
    expect(resolveReadingTarget({ blockId: null, format: 'text', availability: 'unavailable' })).toEqual({ kind: 'unavailable', reason: 'unavailable' });
  });
});
