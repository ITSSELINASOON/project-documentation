/*
 * YAML frontmatter handling for the editor.
 *
 * The metadata panel edits a small set of Starlight fields; every key it does
 * not know about (editUrl, lastUpdated, prev, next, custom keys, hero image
 * objects, YAML comments) must survive. We therefore edit a YAML Document
 * in place and only touch fields whose visual value actually changed.
 */
import { parseDocument } from 'yaml';
import type { Eol, PageMeta, PreviewMeta } from './types.ts';
import { stableStringify } from './types.ts';

export interface SplitPageResult {
  frontmatter: string;
  body: string;
  eol: Eol;
  bom: boolean;
  hasFrontmatter: boolean;
}

const FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

export function detectEol(text: string): Eol {
  return text.includes('\r\n') ? 'crlf' : 'lf';
}

/** Split a page file into frontmatter and the exact body bytes after it. */
export function splitPage(raw: string): SplitPageResult {
  const bom = raw.charCodeAt(0) === 0xfeff;
  const source = bom ? raw.slice(1) : raw;
  const eol = detectEol(source);
  // Work in LF internally; joinPage restores the file's line endings. This
  // keeps parsing and tests deterministic across Windows and Linux checkouts.
  const text = source.replace(/\r\n/g, '\n');
  const match = FRONTMATTER_RE.exec(text);
  if (!match) return { frontmatter: '', body: text, eol, bom, hasFrontmatter: false };
  return {
    frontmatter: match[1] ?? '',
    body: text.slice(match[0].length),
    eol,
    bom,
    hasFrontmatter: true,
  };
}

export interface JoinPageOptions { eol?: Eol; bom?: boolean }

/** Rebuild a page file. The body is kept byte-for-byte apart from line endings. */
export function joinPage(frontmatter: string, body: string, options: JoinPageOptions = {}): string {
  const fm = frontmatter.replace(/\r\n/g, '\n');
  const fmBlock = fm ? fm + '\n' : '';
  const lf = '---\n' + fmBlock + '---\n' + body.replace(/\r\n/g, '\n');
  const prefix = options.bom ? '\uFEFF' : '';
  return prefix + (options.eol === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scalarText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** Parse frontmatter as plain data. Throws on malformed YAML. */
export function parseFrontmatter(frontmatter: string): Record<string, unknown> {
  if (!frontmatter.trim()) return {};
  const doc = parseDocument(frontmatter);
  if (doc.errors.length) {
    throw new Error('Page frontmatter is not valid YAML: ' + doc.errors[0].message);
  }
  const data = doc.toJS();
  return isRecord(data) ? data : {};
}

/**
 * Validate directly edited YAML frontmatter. Returns an error message or null.
 * Empty frontmatter is allowed (the page then has no metadata keys).
 */
export function validateFrontmatterText(frontmatter: string): string | null {
  if (!frontmatter.trim()) return null;
  const doc = parseDocument(frontmatter);
  if (doc.errors.length) return 'Frontmatter is not valid YAML: ' + doc.errors[0].message;
  const data = doc.toJS();
  if (data === null) {
    if (doc.contents === null) return null;
    return 'Frontmatter must be a YAML mapping of key: value pairs.';
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    return 'Frontmatter must be a YAML mapping of key: value pairs.';
  }
  return null;
}

function orderValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

export function emptyMeta(): PageMeta {
  return {
    title: '',
    description: '',
    sidebarLabel: '',
    sidebarOrder: null,
    sidebarHidden: false,
    template: '',
    heroTitle: '',
    heroTagline: '',
    heroImage: '',
    hasHero: false,
  };
}

/** Read the fields the visual metadata panel understands. */
export function readMeta(frontmatter: string): PageMeta {
  const data = parseFrontmatter(frontmatter);
  const sidebar = isRecord(data.sidebar) ? data.sidebar : {};
  const hero = isRecord(data.hero) ? data.hero : {};
  const template = data.template === 'splash' ? 'splash' : '';
  return {
    title: scalarText(data.title),
    description: scalarText(data.description),
    sidebarLabel: scalarText(sidebar.label),
    sidebarOrder: orderValue(sidebar.order),
    sidebarHidden: sidebar.hidden === true,
    template,
    heroTitle: scalarText(hero.title),
    heroTagline: scalarText(hero.tagline),
    heroImage: typeof hero.image === 'string' ? hero.image : '',
    hasHero: Object.keys(hero).length > 0,
  };
}

export function metaEqual(a: PageMeta, b: PageMeta): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function readPreviewMeta(frontmatter: string): PreviewMeta {
  const data = parseFrontmatter(frontmatter);
  const hero = isRecord(data.hero)
    ? { title: scalarText(data.hero.title), tagline: scalarText(data.hero.tagline), image: scalarText(data.hero.image) }
    : null;
  return {
    title: scalarText(data.title),
    description: scalarText(data.description),
    template: scalarText(data.template),
    hero,
  };
}

function mapIsEmpty(doc: ReturnType<typeof parseDocument>, key: string): boolean {
  const value = doc.get(key) as unknown as { items?: unknown[] } | null;
  if (!value || typeof value !== 'object') return false;
  return Array.isArray(value.items) && value.items.length === 0;
}

function sidebarIsEmpty(doc: ReturnType<typeof parseDocument>): boolean {
  return mapIsEmpty(doc, 'sidebar');
}

function heroIsEmpty(doc: ReturnType<typeof parseDocument>): boolean {
  return mapIsEmpty(doc, 'hero');
}

/**
 * Apply visual metadata edits to the raw frontmatter, preserving every field
 * that did not change. Returns the original string untouched when nothing did.
 */
export function applyMeta(frontmatter: string, next: PageMeta, previous?: PageMeta): string {
  const prev = previous ?? readMeta(frontmatter);
  if (metaEqual(next, prev)) return frontmatter;
  const doc = parseDocument(frontmatter.trim() ? frontmatter : '');
  if (doc.errors.length) {
    throw new Error('Page frontmatter is not valid YAML: ' + doc.errors[0].message);
  }

  if (next.title !== prev.title) {
    if (!next.title.trim()) throw new Error('A page needs a title.');
    doc.set('title', next.title.trim());
  }
  if (next.description !== prev.description) {
    if (next.description.trim()) doc.set('description', next.description.trim());
    else doc.delete('description');
  }

  if (next.sidebarLabel !== prev.sidebarLabel) {
    if (next.sidebarLabel.trim()) doc.setIn(['sidebar', 'label'], next.sidebarLabel.trim());
    else doc.deleteIn(['sidebar', 'label']);
  }
  if (next.sidebarOrder !== prev.sidebarOrder) {
    if (next.sidebarOrder === null) doc.deleteIn(['sidebar', 'order']);
    else doc.setIn(['sidebar', 'order'], next.sidebarOrder);
  }
  if (next.sidebarHidden !== prev.sidebarHidden) {
    if (next.sidebarHidden) doc.setIn(['sidebar', 'hidden'], true);
    else doc.deleteIn(['sidebar', 'hidden']);
  }
  if (sidebarIsEmpty(doc)) doc.delete('sidebar');

  if (next.template !== prev.template) {
    if (next.template) doc.set('template', next.template);
    else doc.delete('template');
  }

  if (next.heroTitle !== prev.heroTitle) {
    if (next.heroTitle.trim()) doc.setIn(['hero', 'title'], next.heroTitle.trim());
    else doc.deleteIn(['hero', 'title']);
  }
  if (next.heroTagline !== prev.heroTagline) {
    if (next.heroTagline.trim()) doc.setIn(['hero', 'tagline'], next.heroTagline.trim());
    else doc.deleteIn(['hero', 'tagline']);
  }
  if (next.heroImage !== prev.heroImage) {
    if (next.heroImage.trim()) doc.setIn(['hero', 'image'], next.heroImage.trim());
    else doc.deleteIn(['hero', 'image']);
  }
  if (heroIsEmpty(doc)) doc.delete('hero');

  return doc.toString({ lineWidth: 0 }).trimEnd();
}

/** Build frontmatter for a brand-new page from visual fields. */
export function createFrontmatter(partial: Partial<PageMeta> & { title: string }): string {
  const base = emptyMeta();
  const next: PageMeta = { ...base, ...partial };
  const source = applyMeta('', next, base);
  return source;
}

/** True when a raw file starts with a frontmatter fence. */
export function hasFrontmatter(raw: string): boolean {
  return FRONTMATTER_RE.test(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
}

/** Title from frontmatter, or '' when absent. */
export function frontmatterTitle(frontmatter: string): string {
  return scalarText(parseFrontmatter(frontmatter).title);
}
