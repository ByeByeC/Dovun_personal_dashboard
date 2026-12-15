import { isolateHistory } from '@codemirror/commands';
import { EditorSelection, Facet, StateEffect, StateField } from '@codemirror/state';
import type { EditorState, Range } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { relativeAssetPath as safeRelativePath } from '@/lib/documents/markdown-assets';
import { normalizeCodeLanguage, codeLanguages } from './markdown-live-languages.js';

export const previewLimit = 150_000;
export const setSourceMode = StateEffect.define<boolean>();
export const freezePreview = StateEffect.define<boolean>();
export const setBindings = StateEffect.define<Record<string, string>>();
export const resolveMarkdownImage = Facet.define<(path: string) => string | undefined>();
export const sourceMode = StateField.define({
  create: () => false,
  update: (v, tr) => tr.effects.find((e) => e.is(setSourceMode))?.value ?? v,
});
const frozen = StateField.define({
  create: () => false,
  update: (v, tr) => tr.effects.find((e) => e.is(freezePreview))?.value ?? v,
});
const bindings = StateField.define<Record<string, string>>({
  create: () => Object.create(null),
  update: (value, transaction) =>
    transaction.effects.find((effect) => effect.is(setBindings))?.value ?? value,
});
function bindingFor(state: EditorState, path: string) {
  const assets = state.field(bindings);
  return Object.prototype.hasOwnProperty.call(assets, path) ? assets[path] : undefined;
}
const busy = (state: EditorState, node: SyntaxNode) =>
  state.selection.ranges.some((sel) => sel.from <= node.to && sel.to >= node.from);
const children = (node: SyntaxNode) => {
  const a: SyntaxNode[] = [];
  for (let n = node.firstChild; n; n = n.nextSibling) a.push(n);
  return a;
};

function jump(view: EditorView, x: number, focus = true) {
  view.dispatch({ selection: EditorSelection.cursor(x), scrollIntoView: true });
  if (focus) view.focus();
}
class Table extends WidgetType {
  constructor(readonly rows: { text: string; at: number }[][]) {
    super();
  }
  eq(other: Table) {
    return JSON.stringify(this.rows) === JSON.stringify(other.rows);
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'lp-table';
    const t = document.createElement('table');
    wrap.append(t);
    this.rows.forEach((row, i) => {
      const tr = document.createElement('tr');
      t.append(tr);
      row.forEach((cell) => {
        const td = document.createElement(i === 0 ? 'th' : 'td');
        td.textContent = cell.text;
        tr.append(td);
        td.tabIndex = 0;
        td.addEventListener('mousedown', (e) => {
          e.preventDefault();
          jump(view, view.posAtDOM(wrap) + cell.at);
        });
        td.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            jump(view, view.posAtDOM(wrap) + cell.at);
          }
        });
      });
    });
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}
class Media extends WidgetType {
  constructor(
    readonly alt: string,
    readonly path: string,
    readonly at: number,
    readonly src?: string,
  ) {
    super();
  }
  eq(o: Media) {
    return this.alt === o.alt && this.path === o.path && this.at === o.at && this.src === o.src;
  }
  toDOM(view: EditorView) {
    const el = document.createElement('span');
    el.className = 'lp-media';
    el.tabIndex = 0;
    if (this.src) {
      const img = document.createElement('img');
      img.src = this.src;
      img.alt = this.alt;
      el.append(img);
    } else el.textContent = '' + this.path;
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      jump(view, view.posAtDOM(el) + this.at);
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        jump(view, view.posAtDOM(el) + this.at);
      }
    });
    return el;
  }
}
class LanguageBadge extends WidgetType {
  constructor(
    readonly label: string,
    readonly at: number,
  ) {
    super();
  }
  eq(o: LanguageBadge) {
    return this.label === o.label && this.at === o.at;
  }
  toDOM(view: EditorView) {
    const el = document.createElement('span');
    el.className = 'lp-language';
    el.textContent = this.label;
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', this.label);
    const select = () => {
      jump(view, view.posAtDOM(el) + this.at, false);
      view.dom.dispatchEvent(new Event('dovun-markdown-language'));
    };
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      select();
    });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        select();
      }
    });
    return el;
  }
}
export function fenceFor(state: EditorState) {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(state.selection.main.head, 1);
  while (node && node.name !== 'FencedCode') node = node.parent;
  if (!node) return null;
  const mark = node.getChild('CodeMark'),
    info = node.getChild('CodeInfo');
  if (!mark) return null;
  const raw = info ? state.doc.sliceString(info.from, info.to) : '';
  const token = /^\S+/.exec(raw)?.[0] ?? '';
  return { node, token, from: info?.from ?? mark.to, to: (info?.from ?? mark.to) + token.length };
}
export function switchLanguage(view: EditorView, lang: string) {
  const fence = fenceFor(view.state);
  if (!fence || view.state.readOnly || view.composing || view.state.field(frozen)) return false;
  const insert = lang === 'plain' ? 'text' : lang;
  view.dispatch({
    changes: { from: fence.from, to: fence.to, insert },
    userEvent: 'input.language',
    annotations: isolateHistory.of('full'),
  });
  return true;
}
function ranges(state: EditorState, blocks: readonly SyntaxNode[]): Range<Decoration>[] {
  const out: Range<Decoration>[] = [];
  const hide = (from: number, to: number) => {
    if (to > from) out.push(Decoration.replace({}).range(from, to));
  };
  const mark = (from: number, to: number, className: string) => {
    if (to > from) out.push(Decoration.mark({ class: className }).range(from, to));
  };
  const text = (n: SyntaxNode) => state.doc.sliceString(n.from, n.to);
  function walk(n: SyntaxNode): void {
    if (render(n) === false) return;
    for (let child = n.firstChild; child; child = child.nextSibling) walk(child);
  }
  function render(n: SyntaxNode) {
    const active = busy(state, n),
      name = n.name;
    if (/^ATXHeading[1-6]$/.test(name)) {
      const m = n.getChild('HeaderMark');
      if (m && !active) {
        hide(m.from, Math.min(n.to, m.to + 1));
        mark(m.to, n.to, 'lp-heading');
      }
    } else if (name === 'StrongEmphasis' || name === 'Emphasis' || name === 'InlineCode') {
      const markers = children(n).filter((x) => x.name === 'EmphasisMark' || x.name === 'CodeMark');
      if (!active && markers.length === 2) {
        const [a, b] = markers;
        hide(a.from, a.to);
        hide(b.from, b.to);
        mark(
          a.to,
          b.from,
          name === 'StrongEmphasis' ? 'lp-strong' : name === 'Emphasis' ? 'lp-em' : 'lp-inline-code',
        );
      }
    } else if (name === 'Image') {
      const url = n.getChild('URL');
      const line = state.doc.lineAt(n.from);
      if (!active && url && line.from === n.from && line.to === n.to) {
        const path = text(url),
          key = safeRelativePath(path);
        const alt = text(n).slice(2).split(']')[0];
        out.push(
          Decoration.replace({
            widget: new Media(
              alt, path, 2,
              (key ? bindingFor(state, key) : undefined) || state.facet(resolveMarkdownImage)[0]?.(path),
            ),
            block: true,
          }).range(n.from, n.to),
        );
      }
      return false;
    } else if (name === 'Link') {
      const url = n.getChild('URL'),
        marks = children(n).filter((x) => x.name === 'LinkMark');
      if (!active && url && marks.length >= 4 && text(marks[0]) === '[') {
        const target = text(url),
          rel = safeRelativePath(target);
        const className = target.startsWith('wwa-material:')
          ? 'lp-material'
          : rel && bindingFor(state, rel) === undefined
            ? 'lp-missing'
            : 'lp-link';
        hide(marks[0].from, marks[0].to);
        hide(marks[1].from, n.to);
        mark(marks[0].to, marks[1].from, className);
        return false;
      }
    } else if (name === 'Table') {
      if (!active && state.doc.lineAt(n.from).from === n.from) {
        const lines = children(n).filter((x) => x.name === 'TableHeader' || x.name === 'TableRow');
        const rows = lines.map((row) =>
          children(row)
            .filter((c) => c.name === 'TableCell')
            .map((c) => ({ text: text(c).trim(), at: c.from - n.from })),
        );
        if (rows.length && rows[0].length) {
          out.push(Decoration.replace({ widget: new Table(rows), block: true }).range(n.from, n.to));
          return false;
        }
      }
    } else if (name === 'FencedCode') {
      const marks = children(n).filter((x) => x.name === 'CodeMark'),
        info = n.getChild('CodeInfo');
      if (marks.length < 2) return false;
      const first = state.doc.lineAt(marks[0].from),
        last = state.doc.lineAt(marks[marks.length - 1].from);
      const token = info ? text(info).split(/\s+/)[0] : '';
      const lang = normalizeCodeLanguage(token);
      const isLineSelected = (line: typeof first) =>
        state.selection.ranges.some((r) => r.from <= line.to && r.to >= line.from);
      const label = codeLanguages.find(([id]) => id === lang)?.[1] ?? (token || 'Text');
      for (let at = first.number; at <= last.number; at++) {
        const line = state.doc.line(at);
        out.push(Decoration.line({ class: 'lp-code-line' }).range(line.from));
      }
      if (!isLineSelected(first)) {
        hide(first.from, first.to);
        out.push(
          Decoration.widget({ widget: new LanguageBadge(label, marks[0].to - first.from), side: -1 }).range(
            first.from,
          ),
        );
      }
      if (!isLineSelected(last)) hide(last.from, last.to);
      // The children beyond the fence markers belong to the code parser.
      return false;
    }
  }
  for (const block of blocks) walk(block);
  return out;
}

function visible(state: EditorState) {
  return !state.field(sourceMode) && state.doc.length <= previewLimit;
}
function decorate(state: EditorState): DecorationSet {
  if (!visible(state)) return Decoration.none;
  return Decoration.set(ranges(state, children(syntaxTree(state).topNode)), true);
}
// Selection only affects intersected top-level blocks. Resolve both boundary
// sides so selections exactly at a block edge also invalidate that block.
function blocksBetween(state: EditorState, from: number, to: number) {
  const root = syntaxTree(state).topNode;
  let first = root.childAfter(from);
  const before = root.childBefore(from);
  if (before && before.to >= from) first = before;
  const found: SyntaxNode[] = [];
  for (let node = first; node && node.from <= to; node = node.nextSibling) found.push(node);
  return found;
}

const decorations = StateField.define({
  create: decorate,
  update(old, tr) {
    const before = tr.startState,
      after = tr.state;
    if (after.field(frozen)) return old.map(tr.changes);
    if (!visible(after)) return Decoration.none;
    if (!visible(before) || before.field(frozen) || before.field(bindings) !== after.field(bindings))
      return decorate(after);
    if (!tr.docChanged && !tr.selection)
      return syntaxTree(before) === syntaxTree(after) ? old : decorate(after);

    const dirty = new Map<number, SyntaxNode>();
    const add = (from: number, to: number) => {
      for (const block of blocksBetween(after, from, to)) dirty.set(block.from, block);
    };
    if (tr.docChanged) {
      // Only reuse surrounding blocks for plain text within a paragraph or
      // a proven interior code line. Markdown structure edits rebuild.
      let local = true;
      let plainBlock: SyntaxNode | undefined;
      let edits = 0;
      tr.changes.iterChanges((a, b, c, d, insert) => {
        edits += 1;
        const previous = blocksBetween(before, a, b),
          current = blocksBetween(after, c, d);
        const block = previous[0],
          next = current[0];
        const interior =
          block &&
          next &&
          (block.name === 'Paragraph' ||
            /^ATXHeading[1-6]$/.test(block.name) ||
            (block.name === 'FencedCode' &&
              before.doc.lineAt(a).number > before.doc.lineAt(block.from).number &&
              before.doc.lineAt(b).number < before.doc.lineAt(block.to).number));
        if (
          !interior ||
          previous.length !== 1 ||
          current.length !== 1 ||
          block.name !== next.name ||
          a <= block.from ||
          b > block.to ||
          tr.changes.mapPos(block.from) !== next.from ||
          tr.changes.mapPos(block.to, 1) !== next.to ||
          !/^[\p{L}\p{N}]*$/u.test(insert.toString()) ||
          !/^[\p{L}\p{N}]*$/u.test(before.doc.sliceString(a, b))
        )
          local = false;
        if (local && block.name === 'Paragraph' && !block.firstChild && !next.firstChild) {
          plainBlock = next;
        }
        for (const node of current) dirty.set(node.from, node);
      });
      if (!local) return decorate(after);
      const unchangedPlainBlock = edits === 1 ? plainBlock : undefined;
      if (unchangedPlainBlock) {
        // A text-only paragraph has no Markdown decorations. If both
        // selections stay inside it, no other block needs to be revealed.
        const inside = (from: number, to: number) => from > unchangedPlainBlock.from && to <= unchangedPlainBlock.to;
        const beforeInside = before.selection.ranges.every(selection =>
          inside(tr.changes.mapPos(selection.from, -1), tr.changes.mapPos(selection.to, 1)));
        const afterInside = after.selection.ranges.every(selection => inside(selection.from, selection.to));
        if (beforeInside && afterInside) return old.map(tr.changes);
      }
    }
    for (const selection of before.selection.ranges)
      add(tr.changes.mapPos(selection.from, -1), tr.changes.mapPos(selection.to, 1));
    for (const selection of after.selection.ranges) add(selection.from, selection.to);
    let next = old.map(tr.changes);
    for (const block of dirty.values()) {
      next = next.update({
        filterFrom: block.from,
        filterTo: block.to,
        filter: (from, to) => from < block.from || to > block.to || from === block.to,
        add: ranges(after, [block]),
        sort: true,
      });
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});
export const previewExtensions = [sourceMode, frozen, bindings, decorations];
