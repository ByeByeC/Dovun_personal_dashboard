import { EditorState, type StateField } from '@codemirror/state';
import type { DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { describe, expect, it } from 'vitest';
import { imagePreview, imageWidthChange, previewExtensions } from './markdown-live-decorations.js';

function parsed(doc: string) {
  const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage, completeHTMLTags: false })] });
  ensureSyntaxTree(state, doc.length, 100);
  return state;
}

describe('markdown image preview range', () => {
  it('keeps a titled image and appends a width comment on the same line', () => {
    const source = '![封面](assets/cover.png "普通标题")';
    const state = parsed(source);
    expect(imagePreview(state, 0)).toMatchObject({ from: 0, to: source.length, width: null, alt: '封面' });
    const change = imageWidthChange(state, 0, 480);
    expect(change?.insert).toBe(`${source}<!-- dovun:image-width=480 -->`);
    const resized = parsed(change!.insert);
    expect(imagePreview(resized, 0)?.width).toBe(480);
    expect(imageWidthChange(resized, 0, 480)).toBeNull();
    expect(imageWidthChange(resized, 0, 320)?.insert).toBe(`${source}<!-- dovun:image-width=320 -->`);
  });

  it('builds a preview decoration for a standalone image without throwing', () => {
    let state = EditorState.create({
      doc: '![封面](assets/cover.png "普通标题")<!-- dovun:image-width=480 -->\n',
      extensions: [markdown({ base: markdownLanguage, completeHTMLTags: false }), ...previewExtensions],
    });
    ensureSyntaxTree(state, state.doc.length, 100);
    state = state.update({ selection: { anchor: state.doc.length } }).state;
    expect(imagePreview(state, 0)?.width).toBe(480);
    const decorations = state.field(previewExtensions[3] as StateField<DecorationSet>);
    expect(decorations.size).toBeGreaterThan(0);
  });

  it('does not preview an image that shares its line with other text', () => {
    const state = parsed('前文 ![图](a.png)<!-- dovun:image-width=480 -->');
    expect(imagePreview(state, 0)).toBeNull();
  });
});
