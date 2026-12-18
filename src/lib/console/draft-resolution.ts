/*
 * Pure validation and line-ending preparation for a resolved draft.
 *
 * Kept out of the console shell so the rules that protect the open page -
 * parseability, blocking validation errors and preserving the remote file's
 * CRLF/LF style - can be unit-tested without a browser.
 */
import { parsePage, type PageSnapshot } from '../editor/page.ts';
import { validatePage } from '../editor/validation.ts';
import type { Eol } from '../editor/types.ts';

/** Preserve CRLF vs LF from the latest remote text, falling back for single-line files. */
export function detectRemoteEol(remoteText: string, fallback: Eol): Eol {
  if (remoteText.includes('\r\n')) return 'crlf';
  if (remoteText.includes('\n')) return 'lf';
  return fallback;
}

/** Convert LF-normalised editor text to the page's recorded line endings. */
export function applyPageEol(text: string, eol: Eol): string {
  const lf = text.replace(/\r\n/g, '\n');
  return eol === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf;
}

/**
 * Prepare a merged or local-choice draft for applying over the latest remote
 * version. Throws before returning anything when the source cannot be parsed
 * or has blocking validation errors, so callers can keep the page and draft
 * untouched on failure.
 */
export function prepareResolvedDraftContent(
  candidate: string,
  remoteText: string,
  fallbackEol: Eol
): { raw: string; parsed: PageSnapshot; eol: Eol } {
  const eol = detectRemoteEol(remoteText, fallbackEol);
  const raw = applyPageEol(candidate, eol);
  let parsed: PageSnapshot;
  try {
    parsed = parsePage(raw);
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : String(err);
    throw new Error(
      'The resolved source is not valid: ' +
        message +
        ' Fix the merged result below or choose Keep local version / Use remote version.'
    );
  }
  const blocking = validatePage(parsed.document, parsed.meta).filter((issue) => issue.level === 'error');
  if (blocking.length) {
    throw new Error(
      'The resolved source has validation errors: ' +
        blocking.map((issue) => issue.message).join(' ') +
        ' Fix the merged result before applying.'
    );
  }
  return { raw, parsed, eol };
}
