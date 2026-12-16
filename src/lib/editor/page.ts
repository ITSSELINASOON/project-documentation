/*
 * Whole-page conversion: YAML frontmatter plus the Markdown/MDX body.
 */
import type { EditorDocument, Eol, PageMeta } from './types.ts';
import { applyMeta, joinPage, readMeta, splitPage } from './frontmatter.ts';
import { parseBody } from './parse.ts';
import { serializeBody } from './serialize.ts';

export interface PageSnapshot {
  raw: string;
  frontmatter: string;
  body: string;
  bom: boolean;
  eol: Eol;
  meta: PageMeta;
  document: EditorDocument;
}

export function parsePage(raw: string): PageSnapshot {
  const parts = splitPage(raw);
  return {
    raw,
    frontmatter: parts.frontmatter,
    body: parts.body,
    bom: parts.bom,
    eol: parts.eol,
    meta: readMeta(parts.frontmatter),
    document: parseBody(parts.body, parts.eol),
  };
}

export interface SerializePageInput {
  snapshot: PageSnapshot;
  document: EditorDocument;
  meta: PageMeta;
}

/**
 * Rebuild a page. Frontmatter is only rewritten when one of the visual
 * metadata fields changed; untouched YAML is emitted verbatim.
 */
export function serializePage(input: SerializePageInput): string {
  const frontmatter = applyMeta(input.snapshot.frontmatter, input.meta, input.snapshot.meta);
  const body = serializeBody(input.document);
  return joinPage(frontmatter, body, { eol: input.snapshot.eol, bom: input.snapshot.bom });
}

/** Rebuild from a source-editor buffer, parsing it first for validation. */
export function serializeRawPage(snapshot: PageSnapshot, raw: string): string {
  parsePage(raw);
  return raw;
}

/** Starlight URL for a content path, relative to the configured site base. */
export function liveUrlForPage(pagePath: string, contentRoot: string, siteBase: string): string {
  const base = siteBase.replace(/\/$/, '');
  const prefix = contentRoot.replace(/\/$/, '') + '/';
  let rel = pagePath.slice(prefix.length).replace(/\.mdx?$/i, '');
  if (rel === 'index') return base + '/';
  if (rel.endsWith('/index')) rel = rel.slice(0, -'/index'.length);
  return base + '/' + rel + '/';
}

/** Path shown in the console, relative to the content root. */
export function pageDisplayPath(pagePath: string, contentRoot: string): string {
  const prefix = contentRoot.replace(/\/$/, '') + '/';
  return pagePath.startsWith(prefix) ? pagePath.slice(prefix.length) : pagePath;
}

/** Empty body in the same shape the parser produces. */
export function emptyBody(eol: Eol = 'lf'): EditorDocument {
  return { type: 'doc', attrs: { trailing: '\n', eol }, content: [{ type: 'paragraph' }] };
}
