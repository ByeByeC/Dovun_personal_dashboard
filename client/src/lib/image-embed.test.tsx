import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { clampImageWidth, imageWidthComment, readImageWidthComment } from './image-embed.js';
import { MarkdownView } from '../components/shared/MarkdownView.js';

describe('image embed width', () => {
  it('accepts only an in-range width comment', () => {
    expect(readImageWidthComment(imageWidthComment(480))).toBe(480);
    expect(readImageWidthComment(' <!-- dovun:image-width=64 --> ')).toBe(64);
    expect(readImageWidthComment('<!-- dovun:image-width=1600 -->')).toBe(1600);
    expect(readImageWidthComment('<!-- dovun:image-width=63 -->')).toBeNull();
    expect(readImageWidthComment('<!-- dovun:image-width=1601 -->')).toBeNull();
    expect(readImageWidthComment('普通标题')).toBeNull();
  });

  it('refuses to store a width when the column is narrower than 64px', () => {
    expect(clampImageWidth(20, 40)).toBeNull();
    expect(clampImageWidth(900, 320)).toBe(320);
    expect(clampImageWidth(10, 400)).toBe(64);
    expect(clampImageWidth(2000, 2000)).toBe(1600);
  });

  it('keeps a normal title and hides the width comment in reading', () => {
    const html = renderToStaticMarkup(<MarkdownView editorReading content={'![封面](assets/cover.png "普通标题")<!-- dovun:image-width=480 -->'} />);
    expect(html).toContain('alt="封面"');
    expect(html).toContain('title="普通标题"');
    expect(html).toContain('width="480"');
    expect(html).toContain('data-image-embed="block"');
    expect(html).not.toContain('dovun:image-width');
  });

  it('leaves an image beside text inline', () => {
    const html = renderToStaticMarkup(<MarkdownView editorReading content={'见 ![图](a.png)<!-- dovun:image-width=480 --> 这里'} />);
    expect(html).not.toContain('data-image-embed="block"');
    expect(html).toContain('width="480"');
    expect(html).toContain('这里');
    expect(html).not.toContain('dovun:image-width');
  });
});
