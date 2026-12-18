/*
 * Expressive Code fence metadata helpers.
 *
 * The parser stores everything after the language in the `meta` attribute and
 * the serializer writes it back unchanged. The editor only edits tokens that
 * Expressive Code actually supports in this site's Starlight configuration:
 *
 *   title="path/to/file.ts"   frame title (plugin-frames)
 *   {1,3-5}                   highlighted lines (plugin-text-markers)
 *
 * Every other token is preserved verbatim so existing code blocks never lose
 * options such as `wrap`, `frame="none"` or labelled markers.
 */
export interface ParsedCodeMeta {
  raw: string;
  title: string | null;
  /** Expanded, sorted, unique 1-based line numbers from a bare `{...}` token. */
  highlights: number[];
  /** Canonical range spec such as `1,3-5`, or '' when there is no range token. */
  highlightSpec: string;
}

const TITLE_RE = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|([^\s]+))/;
const RANGE_BODY = '(?:\\d+(?:-\\d+)?)(?:\\s*,\\s*\\d+(?:-\\d+)?)*';
const RANGE_RE = new RegExp('(?:^|\\s)\\{(' + RANGE_BODY + ')\\}');
const REMOVE_RANGE_RE = new RegExp('(^|\\s)\\{' + RANGE_BODY + '\\}');

function extractTitle(raw: string): string | null {
  const match = TITLE_RE.exec(raw);
  if (!match) return null;
  const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
  return value || null;
}

function removeTitle(raw: string): string {
  return raw.replace(/(?:^|\s)title=(?:"[^"]*"|'[^']*'|[^\s]+)/, ' ').trim();
}

function extractRangeSpec(raw: string): string {
  const match = RANGE_RE.exec(raw);
  return match ? match[1] : '';
}

function removeBareRange(raw: string): string {
  return raw.replace(REMOVE_RANGE_RE, '$1 ').replace(/\s+/g, ' ').trim();
}

/** Expand a range spec such as `1, 3-5` into sorted unique line numbers. */
export function parseLineRangeSpec(spec: string): number[] {
  const lines = new Set<number>();
  for (const part of String(spec ?? '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(trimmed);
    if (range) {
      let start = Number(range[1]);
      let end = Number(range[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) continue;
      if (start > end) [start, end] = [end, start];
      if (start < 1) start = 1;
      if (end > 10000) end = 10000;
      for (let line = start; line <= end; line += 1) lines.add(line);
      continue;
    }
    if (/^\d+$/.test(trimmed)) {
      const line = Number(trimmed);
      if (Number.isSafeInteger(line) && line >= 1 && line <= 10000) lines.add(line);
    }
  }
  return [...lines].sort((a, b) => a - b);
}

/** Canonical compact spec (`1,3-5`) for a list of line numbers. */
export function formatLineRangeSpec(lines: number[]): string {
  const sorted = [...new Set(lines.filter((line) => Number.isInteger(line) && line >= 1))].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const start = sorted[index];
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      end = sorted[index + 1];
      index += 1;
    }
    parts.push(start === end ? String(start) : start + '-' + end);
  }
  return parts.join(',');
}

/** Parse an edited highlight input (`1, 3-5`) into a canonical spec, or '' if invalid/empty. */
export function normalizeHighlightInput(value: string): string {
  return formatLineRangeSpec(parseLineRangeSpec(value));
}

export function parseCodeMeta(meta: unknown): ParsedCodeMeta {
  const raw = typeof meta === 'string' ? meta.trim() : '';
  const spec = extractRangeSpec(raw);
  const highlights = parseLineRangeSpec(spec);
  return { raw, title: extractTitle(raw), highlights, highlightSpec: formatLineRangeSpec(highlights) };
}

export interface CodeMetaPatch {
  title?: string | null;
  highlights?: string | null;
}

/**
 * Update the supported title / line-highlight tokens while preserving every
 * other Expressive Code metadata token. Returns null when no meta remains.
 */
export function updateCodeMeta(meta: unknown, patch: CodeMetaPatch): string | null {
  const parsed = parseCodeMeta(meta);
  const nextTitle = patch.title !== undefined ? String(patch.title ?? '').replace(/[\r\n"]+/g, ' ').trim() : parsed.title ?? '';
  const nextSpec =
    patch.highlights !== undefined ? normalizeHighlightInput(String(patch.highlights ?? '')) : parsed.highlightSpec;
  // Rebuild the two supported tokens from one source of truth; everything
  // else stays untouched and in its original order.
  let rest = removeBareRange(removeTitle(parsed.raw));
  rest = rest.replace(/\s+/g, ' ').trim();
  const tokenParts: string[] = [];
  if (nextTitle) tokenParts.push('title="' + nextTitle + '"');
  if (nextSpec) tokenParts.push('{' + nextSpec + '}');
  if (rest) tokenParts.push(rest);
  return tokenParts.join(' ') || null;
}
