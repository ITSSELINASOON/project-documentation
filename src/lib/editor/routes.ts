/*
 * Route helpers shared by the dashboard health checks, the link picker and the
 * rename/move link rewriter. Routes are site-base-free paths with leading and
 * trailing slashes, derived from content paths the same way Starlight builds
 * them.
 */
import { liveUrlForPage } from './page.ts';
import { compactUrl, isProtocolRelative, schemeOf } from './url-policy.ts';

/** Starlight route for a content file, without the deployment base path. */
export function pageRoute(pagePath: string, contentRoot: string): string {
  const route = liveUrlForPage(pagePath, contentRoot, '');
  return route.startsWith('/') ? route : '/' + route;
}

/**
 * Resolve a relative or root-relative link to the content-relative route an
 * internal page would have, or null when the link is external, an asset, or a
 * fragment-only link.
 */
export function resolveInternalRoute(
  href: string,
  fromRoute: string,
  siteBase: string
): string | null {
  const compact = compactUrl(href);
  if (!compact) return null;
  if (schemeOf(compact)) return null;
  if (isProtocolRelative(compact) || compact.startsWith('\\')) return null;
  if (compact.startsWith('#') || compact.startsWith('?')) return null;

  let url: URL;
  try {
    url = new URL(href.trim(), 'https://docs.invalid' + (fromRoute.startsWith('/') ? fromRoute : '/' + fromRoute));
  } catch {
    return null;
  }
  if (url.origin !== 'https://docs.invalid') return null;
  let path = url.pathname;
  if (!path.startsWith('/')) path = '/' + path;
  const base = siteBase.replace(/\/$/, '');
  if (base && (path === base || path.startsWith(base + '/'))) {
    path = path.slice(base.length) || '/';
  }
  const lastSegment = path.slice(path.lastIndexOf('/') + 1);
  if (lastSegment.includes('.')) return null; // a file/asset link, not a page route
  if (!path.endsWith('/')) path += '/';
  return path;
}
