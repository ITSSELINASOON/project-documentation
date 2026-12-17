/*
 * Project metadata helpers shared by the build-time project list and the
 * console. Keeping the hex validation in one pure module means both read paths
 * apply the same rule and both can be unit-tested in Node.
 */

export const FALLBACK_ACCENT = '#bfe97e';
export const FALLBACK_ACCENT_LIGHT = '#3d6a12';

const HEX_RE = /^#[0-9a-f]{6}$/i;

/** Normalise a six-digit hex colour, or return '' when the value is not one. */
export function hexColor(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return HEX_RE.test(text) ? text.toLowerCase() : '';
}

export function safeAccent(value: unknown, fallback: string = FALLBACK_ACCENT): string {
  return hexColor(value) || fallback;
}
