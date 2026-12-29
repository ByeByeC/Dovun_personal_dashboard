import { WorkspaceImage } from '@/components/shared/WorkspaceImage.js';
import { memo, useRef, type ReactNode } from 'react';
import { DocumentMarkdown } from '@/components/documents/DocumentMarkdown.js';
import { resourceOriginalUrl } from '@/components/documents/ResourceReader.js';
import { MarkdownView } from '@/components/shared/MarkdownView.js';
import type { ResourceDocument } from '@/lib/documents/types.js';
import { safeDocumentLink, type RichBlock, type RichText } from '../../../../server/src/domain/document-content.js';

const headingTags = { 1: 'h1', 2: 'h2', 3: 'h3', 4: 'h4', 5: 'h5', 6: 'h6' } as const;
type HeadingLevel = keyof typeof headingTags;

function escapeInline(value: string) {
  return value.replace(/[\\`*_{}[\]()#+\-.!|~]/g, character => `\\${character}`);
}

function renderInline(parts: RichText[] | undefined) {
  return (parts ?? []).map(part => {
    if (part.break) return ' ';
    const marks = part.marks ?? [];
    if (marks.some(mark => mark.kind === 'code')) return `\`${part.text.replace(/`/g, '\\`')}\``;
    let text = escapeInline(part.text).replace(/\s*\n\s*/g, ' ');
    if (marks.some(mark => mark.kind === 'bold')) text = `**${text}**`;
    if (marks.some(mark => mark.kind === 'italic')) text = `*${text}*`;
    if (marks.some(mark => mark.kind === 'strike')) text = `~~${text}~~`;
    const link = marks.find(mark => mark.kind === 'link');
    if (link?.href && safeDocumentLink(link.href)) text = `[${text}](${link.href})`;
    return text;
  }).join('');
}

function ParagraphBlock({ block }: { block: RichBlock }) {
  if (!block.text?.length) return <p id={block.id} data-paragraph-id={block.id} data-original-text="" />;
  return <MarkdownView content={renderInline(block.text) || ' '} components={{
    p: ({ children }) => <p id={block.id} data-paragraph-id={block.id} data-original-text="">{children}</p>,
  }} />;
}

function HeadingBlock({ block }: { block: RichBlock }) {
  const level = Math.min(6, Math.max(1, block.level ?? 2)) as HeadingLevel;
  const content = `${'#'.repeat(level)} ${renderInline(block.text) || ' '}`;
  const id = block.id;
  if (level === 1) return <MarkdownView content={content} components={{ h1: ({ children }) => <h1 id={id} data-article-heading="" data-level={level}>{children}</h1> }} />;
  if (level === 2) return <MarkdownView content={content} components={{ h2: ({ children }) => <h2 id={id} data-article-heading="" data-level={level}>{children}</h2> }} />;
  if (level === 3) return <MarkdownView content={content} components={{ h3: ({ children }) => <h3 id={id} data-article-heading="" data-level={level}>{children}</h3> }} />;
  if (level === 4) return <MarkdownView content={content} components={{ h4: ({ children }) => <h4 id={id} data-article-heading="" data-level={level}>{children}</h4> }} />;
  if (level === 5) return <MarkdownView content={content} components={{ h5: ({ children }) => <h5 id={id} data-article-heading="" data-level={level}>{children}</h5> }} />;
  return <MarkdownView content={content} components={{ h6: ({ children }) => <h6 id={id} data-article-heading="" data-level={level}>{children}</h6> }} />;
}

function CodeBlock({ block }: { block: RichBlock }) {
  const body = (block.text ?? []).map(part => part.text).join('').replace(/```/g, '``\u200b`');
  return <MarkdownView content={`${'```'}${block.language ?? ''}\n${body}\n${'```'}`} diagrams />;
}

function Block({ block }: { block: RichBlock }): ReactNode {
  const nested = block.children?.map(child => <Block key={child.id} block={child} />);
  switch (block.kind) {
    case 'paragraph': return <ParagraphBlock block={block} />;
    case 'heading': return <HeadingBlock block={block} />;
    case 'codeBlock': return <CodeBlock block={block} />;
    case 'bulletList': return <ul>{nested}</ul>;
    case 'orderedList': return <ol start={block.start}>{nested}</ol>;
    case 'listItem':
    case 'taskItem': return <li>{nested}</li>;
    case 'blockquote': return <blockquote>{nested}</blockquote>;
    case 'table': return <table>{nested}</table>;
    case 'tableRow': return <tr>{nested}</tr>;
    case 'tableCell': return <td>{nested}</td>;
    case 'tableHeader': return <th>{nested}</th>;
    case 'horizontalRule': return <hr />;
    case 'image':
      if (!block.target) return null;
      return <figure className="image-embed" style={block.width ? { width: `min(${block.width}px, 100%)` } : undefined}><WorkspaceImage src={resourceOriginalUrl({ id: block.target.resourceId, revision: block.target.revision })} alt={block.alt ?? ''} style={{ display: 'block', maxWidth: '100%', height: 'auto', width: block.width ? '100%' : undefined }} /></figure>;
    case 'file': return block.label ? <p>{block.label}</p> : null;
    default: return nested ?? null;
  }
}

function MarkdownArticle({ resourceId, content, references }: { resourceId: string; content: string; references?: ResourceDocument['relativeReferences'] }) {
  const paragraphs = useRef(0);
  const headings = useRef(0);
  paragraphs.current = 0;
  headings.current = 0;
  const heading = (level: HeadingLevel) => {
    const Tag = headingTags[level];
    return ({ children }: { children?: ReactNode }) => {
      const id = `${resourceId}-h-${headings.current++}`;
      return <Tag id={id} data-article-heading="" data-level={level}>{children}</Tag>;
    };
  };
  return <DocumentMarkdown content={content} references={references} components={{
    h1: heading(1), h2: heading(2), h3: heading(3), h4: heading(4), h5: heading(5), h6: heading(6),
    p: ({ children }) => {
      const id = `${resourceId}-p-${paragraphs.current++}`;
      return <p id={id} data-original-text="">{children}</p>;
    },
  }} />;
}

/** Memoized so mark painting can wrap text nodes without a parent render recreating them. */
export const ArticleBody = memo(function ArticleBody({ document }: { document: ResourceDocument }) {
  if (document.format === 'text' && typeof document.content === 'string') {
    return <p id={`${document.id}-p-0`} data-original-text="">{document.content}</p>;
  }
  if (document.format === 'markdown' && typeof document.content === 'string') {
    return <MarkdownArticle resourceId={document.id} content={document.content} references={document.relativeReferences} />;
  }
  if (document.format === 'richdoc-v1' && typeof document.content !== 'string') {
    return <>{document.content.blocks.map(block => <Block key={block.id} block={block} />)}</>;
  }
  return null;
}, (prev, next) => prev.document.id === next.document.id && prev.document.revision === next.document.revision && prev.document.contentHash === next.document.contentHash && JSON.stringify(prev.document.relativeReferences ?? []) === JSON.stringify(next.document.relativeReferences ?? []));
