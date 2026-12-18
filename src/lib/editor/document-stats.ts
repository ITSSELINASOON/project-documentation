/*
 * Document statistics, outline headings and live diagnostics.
 *
 * Pure functions over the plain editor JSON model. The inspector calls these
 * on a debounce; save-time validation stays in validation.ts.
 */
import { MARK, NODE, plainText, type DocNode, type EditorDocument } from './types.ts';
import { pageRoute, resolveInternalRoute } from './routes.ts';
import { walkNodes, type Issue } from './validation.ts';

export interface DocumentStats {
  words: number;
  characters: number;
  paragraphs: number;
  headings: number;
  images: number;
  codeBlocks: number;
  tables: number;
  preservedBlocks: number;
  readingMinutes: number;
}

export function computeDocumentStats(document: EditorDocument): DocumentStats {
  let words = 0;
  let characters = 0;
  let paragraphs = 0;
  let headings = 0;
  let images = 0;
  let codeBlocks = 0;
  let tables = 0;
  let preservedBlocks = 0;
  const textParts: string[] = [];
  walkNodes(document.content ?? [], (node) => {
    if (node.type === NODE.text) {
      const text = node.text ?? '';
      if (text.trim()) {
        textParts.push(text);
        words += text.trim().split(/\s+/).filter(Boolean).length;
        characters += text.length;
      }
    } else if (node.type === NODE.paragraph) paragraphs += 1;
    else if (node.type === NODE.heading) headings += 1;
    else if (node.type === NODE.image) images += 1;
    else if (node.type === NODE.codeBlock) codeBlocks += 1;
    else if (node.type === NODE.table) tables += 1;
    else if (node.type === NODE.mdxBlock || node.type === NODE.mdxImport) preservedBlocks += 1;
  });
  // Text is split into separate nodes at marks/hard breaks, so count words on
  // the joined plain text instead of summing per-node words.
  const allText = textParts.join(' ').replace(/\s+/g, ' ').trim();
  words = allText ? allText.split(' ').length : 0;
  characters = allText.length;
  return {
    words,
    characters,
    paragraphs,
    headings,
    images,
    codeBlocks,
    tables,
    preservedBlocks,
    readingMinutes: words > 0 ? Math.max(1, Math.ceil(words / 200)) : 0,
  };
}

export interface OutlineHeading {
  /** Stable-by-position index in document order. */
  index: number;
  level: number;
  text: string;
  /** ProseMirror position of the heading node (text starts at pos + 1). */
  pos: number;
}

/** Size of a JSON node in ProseMirror document positions. */
export function proseMirrorNodeSize(node: DocNode): number {
  if (node.type === NODE.text) return (node.text ?? '').length;
  if (node.type === NODE.hardBreak) return 1;
  if (
    node.type === NODE.image ||
    node.type === NODE.horizontalRule ||
    node.type === NODE.mdxBlock ||
    node.type === NODE.mdxImport
  ) {
    return 1;
  }
  return 2 + (node.content ?? []).reduce((sum, child) => sum + proseMirrorNodeSize(child), 0);
}

/** Top-level headings in document order with their ProseMirror positions. */
export function collectOutlineHeadings(document: EditorDocument): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  let offset = 0;
  for (const node of document.content ?? []) {
    if (node.type === NODE.heading) {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 2) || 2));
      const text = plainText(node).replace(/\s+/g, ' ').trim() || 'Untitled heading';
      headings.push({ index: headings.length, level, text, pos: offset });
    }
    offset += proseMirrorNodeSize(node);
  }
  return headings;
}

/** GitHub-ish text slug used for heading-id diagnostics. */
export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~\[\]()<>]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'section';
}

export interface DiagnosticsOptions {
  pagePath: string;
  knownPagePaths: readonly string[];
  contentRoot: string;
  siteBase: string;
  /** Repository-relative or page-relative missing image sources discovered by the shell. */
  missingImages?: readonly string[];
}

/**
 * Extra live diagnostics beyond validatePage: duplicate heading ids/text, empty
 * sections, broken relative internal page links and missing local images.
 */
export function collectDocumentDiagnostics(document: EditorDocument, options: DiagnosticsOptions): Issue[] {
  const issues: Issue[] = [];
  const warn = (message: string): void => {
    if (!issues.some((issue) => issue.message === message)) issues.push({ level: 'warning', message });
  };
  const headings = collectOutlineHeadings(document);
  const counts = new Map<string, number>();
  for (const heading of headings) {
    const slug = headingSlug(heading.text);
    counts.set(slug, (counts.get(slug) ?? 0) + 1);
  }
  for (const [slug, count] of counts) {
    if (count > 1) {
      const sample = headings.find((heading) => headingSlug(heading.text) === slug);
      warn('Duplicate heading id "' + slug + '" (' + count + ' headings share the text “' + (sample?.text ?? '') + '”). Rename one so anchors stay unambiguous.');
    }
  }
  const blocks = document.content ?? [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block.type !== NODE.heading) continue;
    const level = Number(block.attrs?.level ?? 2) || 2;
    const next = blocks[index + 1];
    const nextHeading = next?.type === NODE.heading ? Number(next.attrs?.level ?? 2) || 2 : null;
    if (!next || (nextHeading !== null && nextHeading <= level)) {
      warn('Section “' + plainText(block).trim() + '” is empty.');
    }
  }

  const fromRoute = pageRoute(options.pagePath, options.contentRoot);
  const knownRoutes = new Set<string>();
  for (const path of [...options.knownPagePaths, options.pagePath]) {
    knownRoutes.add(pageRoute(path, options.contentRoot).toLowerCase());
  }
  walkNodes(blocks, (node) => {
    for (const mark of node.marks ?? []) {
      if (mark.type !== MARK.link) continue;
      const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href.trim() : '';
      if (!href) continue;
      const targetRoute = resolveInternalRoute(href, fromRoute, options.siteBase);
      if (!targetRoute) continue;
      if (!knownRoutes.has(targetRoute.toLowerCase())) {
        warn('Internal link “' + href + '” does not resolve to a page in this project (it may be broken).');
      }
    }
  });

  for (const src of options.missingImages ?? []) {
    warn('Image reference not found in the repository: ' + src);
  }
  return issues;
}
