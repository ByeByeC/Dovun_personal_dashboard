import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root } from 'mdast';
import { canInsertMarkdownReference, editorReadingBreaks, markdownBuffer, markdownHardBreak } from './markdown-source.js';

describe('editor source preservation', () => {
  it('preserves BOM and uniform CRLF, and refuses to rewrite mixed line endings', () => {
    const source = '\uFEFFα\r\n\r\nβ\r\n';
    const buffer = markdownBuffer(source);
    expect(buffer.readOnly).toBe(false);
    expect(buffer.restore(buffer.text.replace('β', 'B'))).toBe('\uFEFFα\r\n\r\nB\r\n');
    const mixed = markdownBuffer('a\n\r\nb\r');
    expect(mixed.readOnly).toBe(true);
    expect(mixed.restore('other')).toBe('a\n\r\nb\r');
  });

  it('inserts ordinary, fenced and table hard breaks without rewriting existing source', () => {
    expect(markdownHardBreak('text', 4, 4)).toBe('  \n');
    const fenced = '~~~js\nabc\n~~~';
    expect(markdownHardBreak(fenced, 9, 9)).toBe('\n');
    const table = '| A |\n| - |\n| text |';
    expect(markdownHardBreak(table, table.indexOf('text') + 1, table.indexOf('text') + 1)).toBe('<br>');
    expect(canInsertMarkdownReference(fenced, 9, 9)).toBe(false);
    expect(canInsertMarkdownReference('text', 2, 2)).toBe(true);
  });

  it('renders soft and hard breaks exactly once, scoped to editor reading', async () => {
    const parser = unified().use(remarkParse).use(remarkGfm);
    const editor = unified().use(remarkParse).use(remarkGfm).use(editorReadingBreaks);
    const source = 'A\nB  \nC\n\n~~~js\nx\ny\n~~~\n\n| A |\n| - |\n| x<br>y |';
    const ordinary = parser.parse(source);
    const rendered = await editor.run(editor.parse(source)) as Root;
    expect(ordinary.children[0].type).toBe('paragraph');
    expect(rendered.children[0]).toMatchObject({ type: 'paragraph', children: [
      { type: 'text', value: 'A' }, { type: 'break' }, { type: 'text', value: 'B' }, { type: 'break' }, { type: 'text', value: 'C' },
    ] });
    expect(rendered.children[1]).toMatchObject({ type: 'code', value: 'x\ny' });
    expect(rendered.children[2]).toMatchObject({ type: 'table', children: [{}, { children: [{ children: [{ type: 'text' }, { type: 'break' }, { type: 'text' }] }] }] });
  });

  it('keeps references out of protected syntax even when both selection endpoints are outside it', () => {
    for (const syntax of ['`code`', '[link](url)', '![alt](image.png)']) {
      const source = `left ${syntax} right`;
      expect(canInsertMarkdownReference(source, 1, source.length - 1)).toBe(false);
    }
    const defined = 'left [ref][id] right\n\n[id]: url';
    expect(canInsertMarkdownReference(defined, 1, 18)).toBe(false);
    const table = '| first | second |\n| --- | --- |\n| x | y |';
    expect(canInsertMarkdownReference(table, 3, 6)).toBe(true);
    expect(canInsertMarkdownReference(table, 3, 12)).toBe(false);
    expect(canInsertMarkdownReference('A😀Z', 2, 2)).toBe(false);
    expect(canInsertMarkdownReference('A😀Z', 1, 3)).toBe(true);
  });
});
