import type { Html, Image, Root, Text } from 'mdast';

export const imageWidthMin = 64;
export const imageWidthMax = 1600;
const commentPattern = /^<!--\s*dovun:image-width=(\d+)\s*-->$/;

export function imageWidthComment(width: number) {
  return `<!-- dovun:image-width=${width} -->`;
}

/** A width comment is only the exact marker with an integer from 64 to 1600. */
export function readImageWidthComment(value: string): number | null {
  const match = commentPattern.exec(value.trim());
  if (!match) return null;
  const width = Number(match[1]);
  return Number.isInteger(width) && width >= imageWidthMin && width <= imageWidthMax ? width : null;
}

/** Display size for a drag. A column narrower than 64px cannot store a width. */
export function clampImageWidth(width: number, column: number) {
  const cap = Math.min(imageWidthMax, Math.floor(column));
  if (cap < imageWidthMin) return null;
  return Math.min(cap, Math.max(imageWidthMin, Math.round(width)));
}

function isSpace(node: { type: string; value?: string }): node is Text {
  return node.type === 'text' && /^\s*$/.test(node.value ?? '');
}

/** Move a same-line width comment onto the image and mark a paragraph that holds only that image. */
export function imageEmbedWidths() {
  return (tree: Root) => {
    const visit = (node: { type: string; children?: Array<{ type: string; value?: string; data?: { hProperties?: Record<string, unknown> } }> }) => {
      const children = node.children;
      if (!children) return;
      for (let index = 0; index < children.length; index += 1) {
        const child = children[index];
        if (child.type === 'image') {
          let cursor = index + 1;
          while (cursor < children.length && isSpace(children[cursor])) cursor += 1;
          const comment = children[cursor];
          if (comment?.type === 'html') {
            const width = readImageWidthComment(comment.value ?? '');
            if (width) {
              children.splice(cursor, 1);
              const image = child as Image;
              const data = image.data ?? (image.data = {});
              const properties = data.hProperties ?? (data.hProperties = {});
              properties.width = width;
            }
          }
        } else visit(child);
      }
      if (node.type !== 'paragraph') return;
      const significant = children.filter((child) => !isSpace(child));
      if (significant.length === 1 && significant[0].type === 'image') {
        const image = significant[0] as Image;
        const data = image.data ?? (image.data = {});
        const properties = data.hProperties ?? (data.hProperties = {});
        properties['data-image-embed'] = 'block';
      }
    };
    visit(tree as unknown as { type: string; children?: Array<Html | Image | Text> });
  };
}

export function imageEmbedProps(properties: Record<string, unknown> | null | undefined) {
  const raw = properties?.width;
  const width = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : undefined;
  const block = properties?.['data-image-embed'] === 'block' || properties?.dataImageEmbed === 'block';
  return { width: width && width >= imageWidthMin && width <= imageWidthMax ? width : undefined, block };
}
