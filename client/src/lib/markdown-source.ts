import type { PhrasingContent, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const parser = unified().use(remarkParse).use(remarkGfm);

export function markdownBuffer(source: string) {
  const separator = /\r\n|\n|\r/.exec(source)?.[0] ?? '\n';
  const readOnly = separator === '\r\n' ? /\r(?!\n)|(?<!\r)\n/.test(source) : separator === '\r' ? /\n/.test(source) : /\r/.test(source);
  return {
    text: source.replace(/\r\n?/g, '\n'),
    readOnly,
    restore: (text: string) => readOnly ? source : separator === '\n' ? text : text.replace(/\n/g, separator),
  };
}

function containingBlock(source: string, from: number, to: number, kinds: string[]) {
  let found: string | undefined;
  const visit = (node: ReturnType<typeof parser.parse> | import('mdast').Nodes) => {
    const pos = node.position;
    if (pos?.start.offset == null || pos.end.offset == null || from < pos.start.offset || to > pos.end.offset) return;
    if (kinds.includes(node.type)) found = node.type;
    if ('children' in node) node.children.forEach(visit);
  };
  visit(parser.parse(source) as Root);
  return found;
}

export function markdownHardBreak(source: string, from: number, to: number) {
  const block = containingBlock(source, from, to, ['code', 'tableCell']);
  if (block === 'tableCell') return '<br>';
  if (block === 'code' || inFenceAtEnd(source, from)) return '\n';
  return '  \n';
}

function inFenceAtEnd(source: string, offset: number, tree = parser.parse(source) as Root) {
  // At EOF an unfinished fence's value may end before the final blank lines.
  const nodes = tree.children;
  const last = nodes[nodes.length - 1];
  if (last?.type !== 'code' || last.position?.start.offset == null || offset < last.position.start.offset) return false;
  const lines = source.slice(last.position.start.offset).split('\n');
  const opening = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0])?.[1];
  return Boolean(opening && !lines.slice(1).some((line) => {
    const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
    return closing?.[0] === opening[0] && closing.length >= opening.length;
  }));
}

export function canInsertMarkdownReference(source: string, from: number, to: number) {
  if (from < 0 || to < from || to > source.length || !Number.isInteger(from) || !Number.isInteger(to)) return false;
  const splitsCharacter = (offset: number) =>
    /[\uD800-\uDBFF]/.test(source[offset - 1] ?? '') && /[\uDC00-\uDFFF]/.test(source[offset] ?? '');
  if (splitsCharacter(from) || splitsCharacter(to)) return false;
  const tree = parser.parse(source) as Root;
  const forbidden = new Set(['code', 'inlineCode', 'link', 'linkReference', 'image', 'imageReference', 'definition']);
  const touchesProtected = (node: Root | import('mdast').Nodes): boolean => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined || from > end || to < start) return false;
    if (forbidden.has(node.type)) return from === to ? from >= start && from <= end : from < end && to > start;
    if (node.type === 'table') {
      const cell = node.children.flatMap(row => row.children).find(cell =>
        from >= (cell.position?.start.offset ?? Infinity) && to <= (cell.position?.end.offset ?? -1));
      return !cell || touchesProtected(cell);
    }
    return 'children' in node && node.children.some(touchesProtected);
  };
  return !touchesProtected(tree) && !inFenceAtEnd(source, from, tree);
}

/** Only editor reading views opt in. Code and existing hard breaks are unaffected. */
export function editorReadingBreaks() {
  return (tree: Root) => {
    const visit = (node: import('mdast').Nodes, paragraph = false, tableCell = false): void => {
      if (!('children' in node)) return;
      const inParagraph = paragraph || node.type === 'paragraph';
      const inTableCell = tableCell || node.type === 'tableCell';
      const children: import('mdast').Nodes[] = node.children;
      for (let i = children.length - 1; i >= 0; i -= 1) {
        const child = children[i];
        if (inTableCell && child.type === 'html' && /^<br\s*\/?\s*>$/i.test(child.value)) {
          children.splice(i, 1, { type: 'break' });
        } else if (inParagraph && child.type === 'text' && /\r|\n/.test(child.value)) {
          const replacement: PhrasingContent[] = [];
          child.value.split(/\r\n|\r|\n/).forEach((line, index) => {
            if (index) replacement.push({ type: 'break' });
            if (line) replacement.push({ type: 'text', value: line });
          });
          children.splice(i, 1, ...replacement);
        } else visit(child, inParagraph, inTableCell);
      }
    };
    visit(tree);
  };
}

export function downloadMarkdown(source: string, filename: string) {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
