/*
 * Shared URL policy for links and images.
 *
 * The save-time validator, the editor dialogs and the preview renderer all
 * import this module so a URL that is accepted in one place is accepted in all
 * of them. The policy is deliberately conservative:
 *
 * Links:
 *   - relative paths, query-only and fragment hrefs are allowed;
 *   - http:// and https:// are allowed;
 *   - mailto: and tel: are allowed;
 *   - protocol-relative URLs (//host, \\host and mixed slash forms) are rejected;
 *   - every other scheme (javascript:, data:, vbscript:, file:, ...) is rejected.
 *
 * Images:
 *   - relative paths and root-relative public paths (/images/x.png) are allowed;
 *   - http:// and https:// are allowed (the console warns about remote images);
 *   - protocol-relative URLs and every scheme, including data:, are rejected.
 *     The console's pending-upload preview maps a relative src to a data: URL
 *     in the image resolver, which is a trusted step after this check.
 */

export type LinkScheme = '' | 'http' | 'https' | 'mailto' | 'tel' | 'blocked';

export type ImageKind = 'empty' | 'relative' | 'absolute' | 'remote' | 'protocol-relative' | 'blocked';

/** Strip whitespace and control characters before scheme detection. */
export function compactUrl(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 32 || code === 127) continue;
    out += char;
  }
  return out;
}

export function schemeOf(compact: string): string {
  const marker = compact.indexOf(':');
  if (marker <= 0) return '';
  const head = compact.slice(0, marker);
  const first = head.charCodeAt(0);
  const startsWithLetter = (first >= 65 && first <= 90) || (first >= 97 && first <= 122);
  if (!startsWithLetter) return '';
  for (let index = 1; index < head.length; index += 1) {
    const code = head.charCodeAt(index);
    const ok =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 45 ||
      code === 46;
    if (!ok) return '';
  }
  return head.toLowerCase();
}

/** True when a browser would resolve the compact value against another origin. */
export function isProtocolRelative(compact: string): boolean {
  return compact.length >= 2 && /^[/\\]{2}/.test(compact);
}

export interface LinkCheck {
  /** The trimmed value when allowed, otherwise null. */
  href: string | null;
  scheme: LinkScheme;
}

export function checkLinkHref(value: unknown): LinkCheck {
  if (typeof value !== 'string') return { href: null, scheme: 'blocked' };
  const raw = value.trim();
  if (!raw) return { href: null, scheme: 'blocked' };
  const compact = compactUrl(raw);
  if (!compact) return { href: null, scheme: 'blocked' };
  const scheme = schemeOf(compact);
  if (scheme) {
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto' && scheme !== 'tel') {
      return { href: null, scheme: 'blocked' };
    }
    return { href: raw, scheme: scheme as LinkScheme };
  }
  if (isProtocolRelative(compact) || compact.startsWith('\\')) return { href: null, scheme: 'blocked' };
  return { href: raw, scheme: '' };
}

/** Trimmed link href when the shared policy allows it, otherwise null. */
export function safeLinkHref(value: unknown): string | null {
  return checkLinkHref(value).href;
}

export function isSafeLink(value: unknown): boolean {
  return checkLinkHref(value).href !== null;
}

export interface ImageCheck {
  kind: ImageKind;
  /** The trimmed source when allowed (relative, absolute or remote), else null. */
  src: string | null;
}

export function checkImageSrc(value: unknown): ImageCheck {
  if (typeof value !== 'string') return { kind: 'empty', src: null };
  const raw = value.trim();
  if (!raw) return { kind: 'empty', src: null };
  const compact = compactUrl(raw);
  if (!compact) return { kind: 'empty', src: null };
  const scheme = schemeOf(compact);
  if (scheme) {
    if (scheme === 'http' || scheme === 'https') return { kind: 'remote', src: raw };
    return { kind: 'blocked', src: null };
  }
  if (isProtocolRelative(compact) || compact.startsWith('\\')) return { kind: 'protocol-relative', src: null };
  if (raw.startsWith('/')) return { kind: 'absolute', src: raw };
  return { kind: 'relative', src: raw };
}

/** Trimmed image src when the shared policy allows it, otherwise null. */
export function safeImageSrc(value: unknown): string | null {
  return checkImageSrc(value).src;
}
