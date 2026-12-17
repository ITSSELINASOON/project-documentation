/*
 * Document validation and the save-time safety net.
 *
 * Before a page is committed we serialize it and parse the result again. If
 * the editor model does not survive that round trip, the save is blocked: a
 * documentation console must never lose content silently.
 */
import {
  NODE,
  MARK,
  stableStringify,
  stripInternals,
  type DocNode,
  type EditorDocument,
  type PageMeta,
} from './types.ts';
import { serializeBody } from './serialize.ts';
import { parseBody } from './parse.ts';
import { checkImageSrc, checkLinkHref } from './url-policy.ts';

export interface Issue {
  level: 'error' | 'warning';
  message: string;
}

export function isSafeHref(href: string): boolean {
  return checkLinkHref(href).href !== null;
}

export function isRelativeAsset(src: string): boolean {
  const value = src.trim();
  return !!value && !value.startsWith('/') && !value.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(value);
}

export function walkNodes(nodes: DocNode[], visit: (node: DocNode) => void): void {
  for (const node of nodes) {
    visit(node);
    if (node.content?.length) walkNodes(node.content, visit);
  }
}

function walkMarks(nodes: DocNode[], visit: (node: DocNode, markIndex: number) => void): void {
  walkNodes(nodes, (node) => {
    (node.marks ?? []).forEach((_mark, index) => visit(node, index));
  });
}

export function validateDocument(document: EditorDocument): Issue[] {
  const issues: Issue[] = [];
  const error = (message: string) => issues.push({ level: 'error', message });
  const warn = (message: string) => issues.push({ level: 'warning', message });

  if (!document.content?.length) error('The document is empty.');

  walkNodes(document.content ?? [], (node) => {
    if (node.type === NODE.heading && node.attrs?.level === 1) {
      warn('A Heading 1 inside the page body duplicates the page title Starlight renders from frontmatter.');
    }
    if (node.type === NODE.admonition) {
      const kind = node.attrs?.kind;
      if (!['note', 'tip', 'caution', 'danger'].includes(String(kind))) error('Unknown callout kind: ' + String(kind));
    }
    if (node.type === NODE.mdxBlock && !node.attrs?.source) error('An embedded MDX block has no source and cannot be preserved.');
    if (node.type === NODE.image) {
      const src = String(node.attrs?.src ?? '').trim();
      const check = checkImageSrc(src);
      if (check.kind === 'empty') error('An image has no source.');
      else if (check.kind === 'blocked') error('Image source uses a blocked scheme: ' + src);
      else if (check.kind === 'protocol-relative') error('Image source uses a protocol-relative URL, which is not allowed: ' + src);
      else if (check.kind === 'remote') warn('Image is loaded from another site; uploading it into the repository is safer: ' + src);
      else if (check.kind === 'absolute') warn('Image uses a public absolute path; repo-relative content images are recommended: ' + src);
    }
    if (node.type === NODE.table) {
      const rows = node.content ?? [];
      const widths = new Set(rows.map((row) => (row.content ?? []).length));
      if (widths.size > 1) warn('Table rows have different column counts; the saved Markdown will pad missing cells.');
      walkNodes(rows, (cell) => {
        if ((cell.type === NODE.tableHeader || cell.type === NODE.tableCell) && (Number(cell.attrs?.colspan ?? 1) > 1 || Number(cell.attrs?.rowspan ?? 1) > 1)) {
          warn('Merged table cells cannot be represented in Markdown tables.');
        }
      });
    }
  });

  walkMarks(document.content ?? [], (node, index) => {
    const mark = node.marks?.[index];
    if (!mark) return;
    if (mark.type === MARK.link) {
      const href = String(mark.attrs?.href ?? '');
      if (!isSafeHref(href)) error('Link target is empty or uses a blocked scheme: ' + href);
    }
    if (mark.type === MARK.textStyle) {
      const color = String(mark.attrs?.color ?? '');
      if (color && !/^#[0-9a-f]{6}$/i.test(color)) warn('Text colour is not a plain six-digit hex value: ' + color);
    }
  });

  issues.push(...validateRoundTrip(document));
  return dedupe(issues);
}

function contentForComparison(document: EditorDocument): DocNode[] {
  const content = [...(document.content ?? [])];
  while (content.length) {
    const last = content[content.length - 1];
    const text = (last.content ?? []).map((child) => child.text ?? '').join('');
    if (last.type === NODE.paragraph && !text && !last.attrs?.source) content.pop();
    else break;
  }
  return content;
}

export function validateRoundTrip(document: EditorDocument): Issue[] {
  try {
    const markdown = serializeBody(document);
    const reparsed = parseBody(markdown, 'lf');
    const before = stableStringify(contentForComparison(document).map((node) => stripInternals(node)));
    const after = stableStringify(contentForComparison(reparsed).map((node) => stripInternals(node)));
    if (before === after) return [];
    return [{
      level: 'error',
      message: 'Save blocked: converting this edit to Markdown would change the document. Undo the last change, or use the source editor for this section.',
    }];
  } catch (err) {
    return [{ level: 'error', message: 'Save blocked: the Markdown conversion failed. ' + String(err) }];
  }
}

export function validateMeta(meta: PageMeta): Issue[] {
  const issues: Issue[] = [];
  if (!meta.title.trim()) issues.push({ level: 'error', message: 'A page needs a title.' });
  if (meta.description.length > 200) issues.push({ level: 'warning', message: 'Description is longer than 200 characters; search results usually truncate it.' });
  if (meta.sidebarOrder !== null && (!Number.isFinite(meta.sidebarOrder) || !Number.isInteger(meta.sidebarOrder))) {
    issues.push({ level: 'error', message: 'Sidebar order must be a whole number.' });
  }
  if (meta.template === 'splash' && !meta.hasHero && !meta.heroTitle.trim()) {
    issues.push({ level: 'warning', message: 'Splash pages usually define a hero title and tagline.' });
  }
  return issues;
}

export function validatePage(document: EditorDocument, meta: PageMeta): Issue[] {
  return dedupe([...validateMeta(meta), ...validateDocument(document)]);
}

function dedupe(issues: Issue[]): Issue[] {
  const seen = new Set<string>();
  const out: Issue[] = [];
  for (const issue of issues) {
    const key = issue.level + ':' + issue.message;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  return out;
}

export function collectImageSources(document: EditorDocument): string[] {
  const sources: string[] = [];
  walkNodes(document.content ?? [], (node) => {
    if (node.type === NODE.image) {
      const src = String(node.attrs?.src ?? '');
      if (src) sources.push(src);
    }
  });
  return sources;
}

export function countWords(document: EditorDocument): number {
  let text = '';
  walkNodes(document.content ?? [], (node) => {
    if (node.type === NODE.text) text += (node.text ?? ' ') + ' ';
  });
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

export function formatIssues(issues: Issue[]): string {
  return issues.map((issue) => (issue.level === 'error' ? 'Error: ' : 'Warning: ') + issue.message).join('\n');
}
