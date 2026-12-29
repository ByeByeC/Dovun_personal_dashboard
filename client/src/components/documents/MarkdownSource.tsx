import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import { markEditorComposition } from '@/lib/editor-flush.js';
import { Textarea } from '@/components/ui/textarea.js';
import { markdownBuffer, markdownHardBreak } from '@/lib/markdown-source.js';

type Selection = { from: number; to: number };
type Snapshot = Selection & { text: string };
export type MarkdownSourceHandle = {
  focus: () => void;
  blur: () => void;
  select: (range: Selection) => boolean;
  bookmark: () => Snapshot | null;
  replace: (range: Selection, insert: string, notify?: boolean) => string | null;
  /** Live preview only. Returns false while an input method owns the selection. */
  setSourceMode?: (source: boolean) => boolean;
};

export function MarkdownSource({ value, onChange, readOnly = false, label, placeholder, onCompositionChange, onPasteFiles, fieldRef, ref, className }: {
  value: string; onChange: (value: string) => void; readOnly?: boolean; label: string; placeholder?: string;
  onCompositionChange?: (active: boolean) => void; onPasteFiles?: (files: File[]) => void;
  fieldRef?: (field: HTMLTextAreaElement | null) => void; ref?: Ref<MarkdownSourceHandle>; className?: string;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const composing = useRef<Snapshot | null>(null);
  useLayoutEffect(() => () => markEditorComposition(composing, false), []);
  const undo = useRef<Snapshot[]>([]);
  const redo = useRef<Snapshot[]>([]);
  const buffer = markdownBuffer(value);
  const last = useRef(buffer.text);
  const selection = useRef<Selection>({ from: 0, to: 0 });
  const read = (): Snapshot | null => {
    const el = field.current;
    return el ? { text: el.value, from: el.selectionStart, to: el.selectionEnd } : null;
  };
  const commit = (text: string) => {
    if (text === last.current) return;
    last.current = text;
    onChange(buffer.restore(text));
  };
  const remember = (snapshot: Snapshot) => {
    undo.current.push(snapshot);
    if (undo.current.length > 100) undo.current.shift();
    redo.current = [];
  };
  const replace = ({ from, to }: Selection, insert: string, notify = true) => {
    const current = read();
    const el = field.current;
    if (!current || !el || readOnly || buffer.readOnly || composing.current || from < 0 || to < from || to > current.text.length) return null;
    remember(current);
    el.setRangeText(insert, from, to, 'end');
    selection.current = { from: el.selectionStart, to: el.selectionEnd };
    if (notify) commit(el.value);
    else last.current = el.value;
    return buffer.restore(el.value);
  };

  useLayoutEffect(() => {
    if (!composing.current && buffer.text !== last.current) {
      last.current = buffer.text;
      undo.current = [];
      redo.current = [];
    }
  }, [buffer.text]);

  const replaceRef = useRef(replace);
  replaceRef.current = replace;
  useImperativeHandle(ref, () => ({
    focus: () => field.current?.focus(), blur: () => field.current?.blur(), bookmark: read,
    select: ({ from, to }) => {
      const current = field.current;
      if (!current || current.readOnly || composing.current) return false;
      current.focus();
      current.setSelectionRange(from, to);
      return document.activeElement === current;
    },
    replace: (range, insert, notify) => replaceRef.current(range, insert, notify),
  }), []);
  useLayoutEffect(() => {
    fieldRef?.(field.current);
    return () => fieldRef?.(null);
  }, [fieldRef]);

  return <Textarea ref={field} className={className} aria-label={label} placeholder={placeholder} value={buffer.text} data-value={buffer.text}
    readOnly={readOnly || buffer.readOnly} spellCheck={false}
    onSelect={(event) => { selection.current = { from: event.currentTarget.selectionStart, to: event.currentTarget.selectionEnd }; }}
    onChange={(event) => {
      const el = event.currentTarget;
      if (!composing.current && el.value !== last.current) remember({ text: last.current, ...selection.current });
      selection.current = { from: el.selectionStart, to: el.selectionEnd };
      commit(el.value);
    }}
    onCompositionStart={() => { composing.current = read(); markEditorComposition(composing, true); onCompositionChange?.(true); }}
    onCompositionEnd={(event) => {
      if (composing.current && composing.current.text !== event.currentTarget.value) remember(composing.current);
      composing.current = null;
      commit(event.currentTarget.value);
      markEditorComposition(composing, false);
      onCompositionChange?.(false);
    }}
    onPaste={(event) => {
      const files = [...event.clipboardData.files];
      if (!readOnly && !buffer.readOnly && files.length && onPasteFiles) { event.preventDefault(); onPasteFiles(files); }
    }}
    onKeyDown={(event) => {
      const el = event.currentTarget;
      if (el.readOnly || event.nativeEvent.isComposing || composing.current) return;
      const key = event.key.toLowerCase();
      if (key === 'enter' && event.shiftKey) {
        event.preventDefault();
        const from = el.selectionStart;
        const to = el.selectionEnd;
        replace({ from, to }, markdownHardBreak(el.value, from, to));
      }
      if (!(event.metaKey || event.ctrlKey) || !['z', 'y'].includes(key)) return;
      event.preventDefault();
      const isRedo = key === 'y' || event.shiftKey;
      const previous = (isRedo ? redo : undo).current.pop();
      const current = read();
      if (!previous || !current) return;
      (isRedo ? undo : redo).current.push(current);
      el.value = previous.text;
      el.setSelectionRange(previous.from, previous.to);
      selection.current = previous;
      commit(previous.text);
    }} />;
}
