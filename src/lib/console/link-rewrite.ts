/*
 * Plan internal-link updates for a page rename/move (or a bulk move).
 *
 * Pure: takes page texts and a map of old path -> new path, returns rewritten
 * page texts plus counts. Links are resolved to page routes with the same
 * resolver the dashboard uses, so only links that really point at a moved page
 * (or live on a moved page) are rewritten. External links, fragments, asset
 * links and links inside opaque raw-MDX blocks are left untouched; raw-block
 * links that appear to target a moved page are reported as warnings.
 */
import { repoPathForAsset } from '../editor/github.ts';
import { parsePage, serializePage } from '../editor/page.ts';
import { pageRoute, resolveInternalRoute } from '../editor/routes.ts';
import { MARK, NODE, type DocNode } from '../editor/types.ts';
import { validatePage, walkNodes } from '../editor/validation.ts';
import { assetSrcForPage } from './assets.ts';
import { relativePageHref } from './page-paths.ts';

export interface PageFile {
  path: string;
  text: string;
}

export interface LinkRewriteChange {
  kind: 'link' | 'image';
  pagePath: string;
  from: string;
  to: string;
  /** Repository path the link/image points at after the move, when it is a page/asset. */
  targetPath: string | null;
}

export interface RewrittenPage {
  /** Original repository path before any move. */
  fromPath: string;
  /** Final repository path after the move. */
  path: string;
  text: string;
  changes: LinkRewriteChange[];
}

export interface LinkRewriteSkip {
  path: string;
  reason: string;
}

export interface LinkRewritePlan {
  updates: RewrittenPage[];
  /** Number of unmoved pages with at least one rewritten link. */
  inboundPages: number;
  /** Link rewrites on unmoved pages (links into moved pages). */
  inboundLinks: number;
  /** Link rewrites on moved pages themselves (their relative links stay valid). */
  selfLinks: number;
  warnings: string[];
  skipped: LinkRewriteSkip[];
}

function splitSuffix(href: string): { path: string; suffix: string } {
  const trimmed = href.trim();
  const hash = trimmed.indexOf('#');
  const query = trimmed.indexOf('?');
  const candidates = [hash, query].filter((index) => index >= 0);
  if (!candidates.length) return { path: trimmed, suffix: '' };
  const index = Math.min(...candidates);
  return { path: trimmed.slice(0, index), suffix: trimmed.slice(index) };
}

function isLocalReferenceTarget(value: string): boolean {
  const v = value.trim();
  if (!v || v.startsWith('#') || v.startsWith('?') || v.startsWith('//')) return false;
  if (v.startsWith('/')) return false; // site-absolute targets do not depend on the source page's folder
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return false;
  if (v.startsWith('\\')) return false;
  return true;
}

/** Attribute names that commonly carry link/image targets on HTML/MDX components. */
const RAW_ATTRIBUTE_NAMES = new Set([
  'href',
  'to',
  'link',
  'url',
  'src',
  'srcset',
  'imagesrcset',
  'poster',
  'image',
  'images',
  'file',
  'path',
  'slug',
  'page',
  'route',
  'action',
  'icon',
  'logo',
  'cover',
  'background',
  'video',
  'audio',
]);

/**
 * Collect targets that look like links inside an opaque raw MDX/HTML block.
 * These are only used for warnings; raw block source is never rewritten.
 */
function rawCandidates(source: string): string[] {
  const found: string[] = [];
  const md = /!?\[[^\]]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = md.exec(source))) {
    const target = match[1] ?? match[2];
    if (target) found.push(target);
  }
  const attr = /\b([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  while ((match = attr.exec(source))) {
    if (!RAW_ATTRIBUTE_NAMES.has(match[1].toLowerCase())) continue;
    const value = (match[2] ?? match[3] ?? '').trim();
    if (!value) continue;
    if (match[1].toLowerCase() === 'srcset' || match[1].toLowerCase() === 'imagesrcset') {
      for (const part of value.split(',')) {
        const candidate = part.trim().split(/\s+/)[0];
        if (candidate) found.push(candidate);
      }
    } else if (!/\s/.test(value)) {
      found.push(value);
    }
  }
  return [...new Set(found)];
}

interface ReferenceLinkUse {
  target: string;
  image: boolean;
}

function normalizeReferenceId(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Relative module specifiers in MDX import/export-from statements. */
function relativeImportSpecifiers(source: string): string[] {
  const found: string[] = [];
  const re = /\bfrom\s+["']([^"']+)["']|\bimport\s+["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    const specifier = (match[1] ?? match[2] ?? '').trim();
    if (specifier.startsWith('.')) found.push(specifier);
  }
  return [...new Set(found)];
}

/**
 * Relative asset/page paths declared in YAML frontmatter (for example
 * `hero.image.file: ./images/hero.png`). Frontmatter is never rewritten by the
 * link rewriter, so moved/copied pages report these paths as warnings.
 */
function frontmatterPathCandidates(text: string): string[] {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return [];
  const found: string[] = [];
  const re = /^[ \t]*(?:-[ \t]+)?[A-Za-z0-9_.-]+:[ \t]*[>|]?[ \t]*["']?((?:\.{1,2}\/)[^\s"'#]+)["']?[ \t]*(?:#.*)?$/gm;
  let line: RegExpExecArray | null;
  while ((line = re.exec(match[1]))) {
    if (line[1]) found.push(line[1]);
  }
  return [...new Set(found)];
}

/**
 * Find targets used by reference-style Markdown links/images whose reference
 * definitions exist in the same page. The editor preserves these paragraphs
 * as opaque raw MDX (not editable inline), so rewriting cannot touch them; the
 * caller warns about the affected targets instead.
 */
function referenceLinkUses(source: string): ReferenceLinkUse[] {
  const definitions = new Map<string, string>();
  const defRe = /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))/gm;
  let match: RegExpExecArray | null;
  while ((match = defRe.exec(source))) {
    const id = normalizeReferenceId(match[1]);
    const target = (match[2] ?? match[3] ?? '').trim();
    if (id && target && !definitions.has(id)) definitions.set(id, target);
  }
  if (!definitions.size) return [];
  const uses: ReferenceLinkUse[] = [];
  const fullRe = /(!?)\[([^\]]*)\]\[([^\]]*)\]/g;
  while ((match = fullRe.exec(source))) {
    const id = normalizeReferenceId(match[3] || match[2] || '');
    const target = definitions.get(id);
    if (target) uses.push({ target, image: match[1] === '!' });
  }
  const shortcutRe = /(?<![!\]])\[([^\]\n]+)\](?![(\[:])/g;
  while ((match = shortcutRe.exec(source))) {
    const id = normalizeReferenceId(match[1]);
    const target = definitions.get(id);
    if (target) uses.push({ target, image: false });
  }
  const seen = new Set<string>();
  return uses.filter((use) => {
    const key = (use.image ? 'img:' : 'link:') + normalizeReferenceId(use.target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function planLinkRewrites(
  pages: readonly PageFile[],
  moves: ReadonlyMap<string, string>,
  contentRoot: string,
  siteBase: string
): LinkRewritePlan {
  const updates: RewrittenPage[] = [];
  const warnings: string[] = [];
  const skipped: LinkRewriteSkip[] = [];
  const seenWarnings = new Set<string>();
  const warn = (message: string): void => {
    if (seenWarnings.has(message)) return;
    seenWarnings.add(message);
    warnings.push(message);
  };

  const routeToPath = new Map<string, string>();
  for (const page of pages) {
    routeToPath.set(pageRoute(page.path, contentRoot).toLowerCase(), page.path);
  }
  const movedOldRoutes = new Set<string>();
  for (const oldPath of moves.keys()) {
    movedOldRoutes.add(pageRoute(oldPath, contentRoot).toLowerCase());
  }

  let inboundPages = 0;
  let inboundLinks = 0;
  let selfLinks = 0;

  for (const page of pages) {
    const movedTo = moves.get(page.path);
    const newPath = movedTo ?? page.path;
    const pageMoved = newPath !== page.path;
    let snapshot;
    try {
      snapshot = parsePage(page.text);
    } catch (err) {
      const reason = err instanceof Error && err.message ? err.message : String(err);
      if (pageMoved) {
        skipped.push({ path: page.path, reason });
        warn('Could not rewrite links in ' + page.path + ': ' + reason);
      }
      continue;
    }

    const fromRoute = pageRoute(page.path, contentRoot);
    const document = snapshot.document;
    const changes: LinkRewriteChange[] = [];

    walkNodes(document.content ?? [], (node) => {
      if (pageMoved && node.type === NODE.image) {
        const src = typeof node.attrs?.src === 'string' ? node.attrs.src : '';
        if (src) {
          const { path: srcPath, suffix } = splitSuffix(src);
          const repoPath = repoPathForAsset(page.path, srcPath);
          if (repoPath) {
            const nextSrc = assetSrcForPage(newPath, repoPath) + suffix;
            if (nextSrc !== src.trim()) {
              node.attrs = { ...(node.attrs ?? {}), src: nextSrc };
              changes.push({ kind: 'image', pagePath: newPath, from: src, to: nextSrc, targetPath: repoPath });
            }
          } else if (isLocalReferenceTarget(src)) {
            warn(
              'A relative image on ' +
                page.path +
                ' could not be resolved for rewriting and was left unchanged; update it by hand: ' +
                src
            );
          }
        }
      }

      if (node.type === NODE.mdxBlock || node.type === NODE.mdxImport) {
        const source = typeof node.attrs?.source === 'string' ? node.attrs.source : '';
        if (node.type === NODE.mdxImport && pageMoved) {
          for (const specifier of relativeImportSpecifiers(source)) {
            warn(
              'A relative import on ' +
                page.path +
                ' may need updating by hand after the move: ' +
                specifier
            );
          }
        }
        for (const candidate of rawCandidates(source)) {
          const targetRoute = resolveInternalRoute(candidate, fromRoute, siteBase);
          if (targetRoute) {
            const key = targetRoute.toLowerCase();
            const targetPath = routeToPath.get(key);
            const targetsMoved = movedOldRoutes.has(key) || Boolean(targetPath && moves.has(targetPath));
            if (targetsMoved || pageMoved) {
              warn(
                'A link inside a raw MDX/HTML block on ' +
                  page.path +
                  ' may need updating by hand: ' +
                  candidate
              );
            }
          } else if (pageMoved && isLocalReferenceTarget(candidate)) {
            // Includes inline images mixed into paragraphs (preserved as raw
            // blocks) and relative file links: they are never rewritten, so
            // report them instead of leaving a silently broken path.
            warn(
              'A link or image inside a raw MDX/HTML block on ' +
                page.path +
                ' may need updating by hand after the move: ' +
                candidate
            );
          }
        }
      }

      if (!node.marks?.length) return;
      for (const mark of node.marks) {
        if (mark.type !== MARK.link) continue;
        const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href : '';
        if (!href) continue;
        const targetRoute = resolveInternalRoute(href, fromRoute, siteBase);
        if (!targetRoute) {
          if (pageMoved && isLocalReferenceTarget(href)) {
            warn(
              'A relative file link on ' +
                page.path +
                ' was left unchanged after the move; update it by hand if needed: ' +
                href
            );
          }
          continue;
        }
        const targetPath = routeToPath.get(targetRoute.toLowerCase());
        if (!targetPath) {
          if (pageMoved && isLocalReferenceTarget(href)) {
            warn(
              'A relative link on ' +
                page.path +
                ' did not resolve to a known page and was left unchanged after the move: ' +
                href
            );
          }
          continue;
        }
        const targetNewPath = moves.get(targetPath) ?? targetPath;
        if (!pageMoved && targetNewPath === targetPath) continue;
        const { suffix } = splitSuffix(href);
        const nextHref = relativePageHref(newPath, targetNewPath, contentRoot) + suffix;
        if (nextHref === href.trim()) continue;
        mark.attrs = { ...(mark.attrs ?? {}), href: nextHref };
        changes.push({ kind: 'link', pagePath: newPath, from: href, to: nextHref, targetPath: targetNewPath });
      }
    });

    // Reference-style links/images are preserved as opaque raw MDX by the
    // inline parser. They are never rewritten; report affected targets.
    for (const use of referenceLinkUses(page.text)) {
      const label = use.image ? 'image' : 'link';
      const targetRoute = resolveInternalRoute(use.target, fromRoute, siteBase);
      if (targetRoute) {
        const key = targetRoute.toLowerCase();
        const targetPath = routeToPath.get(key);
        const targetsMoved = movedOldRoutes.has(key) || Boolean(targetPath && moves.has(targetPath));
        if (targetsMoved || pageMoved) {
          warn(
            'A reference-style ' +
              label +
              ' on ' +
              page.path +
              ' is not rewritten automatically; update it by hand: ' +
              use.target
          );
        }
      } else if (pageMoved && isLocalReferenceTarget(use.target)) {
        warn(
          'A reference-style ' +
            label +
            ' on ' +
            page.path +
            ' may need updating by hand after the move: ' +
            use.target
        );
      }
    }
    if (pageMoved) {
      for (const candidate of frontmatterPathCandidates(page.text)) {
        if (!isLocalReferenceTarget(candidate)) continue;
        warn(
          'A frontmatter path on ' +
            page.path +
            ' is not rewritten automatically; update it by hand after the move: ' +
            candidate
        );
      }
    }

    if (!changes.length) continue;
    for (const change of changes) {
      if (change.kind !== 'link') continue;
      if (pageMoved) selfLinks += 1;
      else inboundLinks += 1;
    }

    let nextText: string;
    try {
      nextText = serializePage({ snapshot, document, meta: snapshot.meta });
      const reparsed = parsePage(nextText);
      const blocking = validatePage(reparsed.document, reparsed.meta).filter((issue) => issue.level === 'error');
      if (blocking.length) {
        const reason = blocking.map((issue) => issue.message).join(' ');
        skipped.push({ path: page.path, reason });
        warn('Left links untouched in ' + page.path + ': ' + reason);
        continue;
      }
    } catch (err) {
      const reason = err instanceof Error && err.message ? err.message : String(err);
      skipped.push({ path: page.path, reason });
      warn('Left links untouched in ' + page.path + ': ' + reason);
      continue;
    }

    if (!pageMoved && changes.some((change) => change.kind === 'link')) inboundPages += 1;
    updates.push({ fromPath: page.path, path: newPath, text: nextText, changes });
  }

  return { updates, inboundPages, inboundLinks, selfLinks, warnings, skipped };
}

export interface CopiedPageRewrite {
  text: string;
  changes: LinkRewriteChange[];
  warnings: string[];
  skipped: boolean;
}

/**
 * Rewrite the outgoing relative links and images of a page copied to a new
 * location, so the copy still points at the original target pages and assets.
 * Same-folder copies are returned byte-for-byte unchanged (their relative
 * links already resolve identically).
 */
export function rewritePageForNewLocation(
  page: PageFile,
  newPath: string,
  allPagePaths: readonly string[],
  contentRoot: string,
  siteBase: string
): CopiedPageRewrite {
  const directoryOf = (path: string): string => path.slice(0, path.lastIndexOf('/'));
  if (directoryOf(page.path) === directoryOf(newPath)) {
    return { text: page.text, changes: [], warnings: [], skipped: false };
  }
  let snapshot;
  try {
    snapshot = parsePage(page.text);
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : String(err);
    return {
      text: page.text,
      changes: [],
      warnings: ['Could not rewrite relative links in the copy of ' + page.path + ': ' + reason],
      skipped: true,
    };
  }
  const routeToPath = new Map<string, string>();
  for (const pagePath of allPagePaths) {
    routeToPath.set(pageRoute(pagePath, contentRoot).toLowerCase(), pagePath);
  }
  const fromRoute = pageRoute(page.path, contentRoot);
  const document = snapshot.document;
  const changes: LinkRewriteChange[] = [];
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  const warn = (message: string): void => {
    if (seenWarnings.has(message)) return;
    seenWarnings.add(message);
    warnings.push(message);
  };

  walkNodes(document.content ?? [], (node) => {
    if (node.type === NODE.image) {
      const src = typeof node.attrs?.src === 'string' ? node.attrs.src : '';
      if (src) {
        const { path: srcPath, suffix } = splitSuffix(src);
        const repoPath = repoPathForAsset(page.path, srcPath);
        if (repoPath) {
          const nextSrc = assetSrcForPage(newPath, repoPath) + suffix;
          if (nextSrc !== src.trim()) {
            node.attrs = { ...(node.attrs ?? {}), src: nextSrc };
            changes.push({ kind: 'image', pagePath: newPath, from: src, to: nextSrc, targetPath: repoPath });
          }
        } else if (isLocalReferenceTarget(src)) {
          warn(
            'A relative image in the copy of ' +
              page.path +
              ' could not be resolved and was left unchanged; update it by hand: ' +
              src
          );
        }
      }
    }

    if (node.type === NODE.mdxBlock || node.type === NODE.mdxImport) {
      const source = typeof node.attrs?.source === 'string' ? node.attrs.source : '';
      if (node.type === NODE.mdxImport) {
        for (const specifier of relativeImportSpecifiers(source)) {
          warn(
            'A relative import inside the copy of ' +
              page.path +
              ' may need updating by hand: ' +
              specifier
          );
        }
      }
      for (const candidate of rawCandidates(source)) {
        const targetRoute = resolveInternalRoute(candidate, fromRoute, siteBase);
        if (targetRoute && routeToPath.has(targetRoute.toLowerCase())) {
          warn(
            'A link inside a raw MDX/HTML block on ' +
              page.path +
              ' may need updating by hand in the copy: ' +
              candidate
          );
        } else if (isLocalReferenceTarget(candidate)) {
          warn(
            'A link or image inside a raw MDX/HTML block on ' +
              page.path +
              ' may need updating by hand in the copy: ' +
              candidate
          );
        }
      }
    }

    if (!node.marks?.length) return;
    for (const mark of node.marks) {
      if (mark.type !== MARK.link) continue;
      const href = typeof mark.attrs?.href === 'string' ? mark.attrs.href : '';
      if (!href) continue;
      const targetRoute = resolveInternalRoute(href, fromRoute, siteBase);
      const targetPath = targetRoute ? routeToPath.get(targetRoute.toLowerCase()) : undefined;
      if (!targetPath) {
        if (isLocalReferenceTarget(href)) {
          warn(
            'A relative file link in the copy of ' +
              page.path +
              ' was left unchanged; update it by hand if needed: ' +
              href
          );
        }
        continue;
      }
      const { suffix } = splitSuffix(href);
      // Targets do not move when a page is copied: point back at the originals.
      const nextHref = relativePageHref(newPath, targetPath, contentRoot) + suffix;
      if (nextHref === href.trim()) continue;
      mark.attrs = { ...(mark.attrs ?? {}), href: nextHref };
      changes.push({ kind: 'link', pagePath: newPath, from: href, to: nextHref, targetPath });
    }
  });

  // Reference-style links/images stay opaque in the copy and are not rewritten.
  for (const use of referenceLinkUses(page.text)) {
    const label = use.image ? 'image' : 'link';
    const targetRoute = resolveInternalRoute(use.target, fromRoute, siteBase);
    if (targetRoute && routeToPath.has(targetRoute.toLowerCase())) {
      warn(
        'A reference-style ' +
          label +
          ' inside the copy of ' +
          page.path +
          ' is not rewritten automatically; update it by hand: ' +
          use.target
      );
    } else if (isLocalReferenceTarget(use.target)) {
      warn(
        'A reference-style ' +
          label +
          ' inside the copy of ' +
          page.path +
          ' may need updating by hand: ' +
          use.target
      );
    }
  }
  for (const candidate of frontmatterPathCandidates(page.text)) {
    if (!isLocalReferenceTarget(candidate)) continue;
    warn(
      'A frontmatter path inside the copy of ' +
        page.path +
        ' is not rewritten automatically; update it by hand: ' +
        candidate
    );
  }

  if (!changes.length) return { text: page.text, changes: [], warnings, skipped: false };

  let nextText: string;
  try {
    nextText = serializePage({ snapshot, document, meta: snapshot.meta });
    const reparsed = parsePage(nextText);
    const blocking = validatePage(reparsed.document, reparsed.meta).filter((issue) => issue.level === 'error');
    if (blocking.length) {
      const reason = blocking.map((issue) => issue.message).join(' ');
      return {
        text: page.text,
        changes: [],
        warnings: [...warnings, 'Left relative links untouched in the copy of ' + page.path + ': ' + reason],
        skipped: true,
      };
    }
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : String(err);
    return {
      text: page.text,
      changes: [],
      warnings: [...warnings, 'Left relative links untouched in the copy of ' + page.path + ': ' + reason],
      skipped: true,
    };
  }

  return { text: nextText, changes, warnings, skipped: false };
}
