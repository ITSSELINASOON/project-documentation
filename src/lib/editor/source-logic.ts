/*
 * Pure editing logic for the Markdown/MDX source editor.
 *
 * Everything here operates on a plain string and selection offsets so it can be
 * unit-tested in Node; the DOM component (src/scripts/editor/source-editor.ts)
 * only applies the returned edits to its textarea.
 */

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
  selectionStart: number;
  selectionEnd: number;
}

export interface TextMatch {
  start: number;
  end: number;
}

export function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  const pos = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < pos; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: pos - lineStart + 1 };
}

export function lineStartAt(text: string, offset: number): number {
  const index = text.lastIndexOf('\n', Math.max(0, offset - 1));
  return index < 0 ? 0 : index + 1;
}

export function lineEndAt(text: string, offset: number): number {
  const index = text.indexOf('\n', Math.max(0, offset));
  return index < 0 ? text.length : index;
}

/** Enter-key behaviour: continue lists/quotes, add indentation after openers. */
export function computeEnterEdit(text: string, start: number, end: number): TextEdit {
  const from = Math.max(0, Math.min(text.length, start));
  const to = Math.max(from, Math.min(text.length, end));
  const lineStart = lineStartAt(text, from);
  const before = text.slice(lineStart, from);
  const indentMatch = /^[ \t]*/.exec(before);
  const indent = indentMatch ? indentMatch[0] : '';
  const contentBefore = before.slice(indent.length);

  // A selection that spans multiple lines just becomes an indented newline.
  if (text.slice(from, to).includes('\n')) {
    const insert = '\n' + indent;
    return { from, to, insert, selectionStart: from + insert.length, selectionEnd: from + insert.length };
  }

  const list = /^([-+*]|\d+[.)])([ \t]+)(\[[ xX]\][ \t]+)?(.*)$/.exec(contentBefore);
  if (list) {
    if (!list[4].trim()) {
      // Enter on an empty list item exits the list, leaving a clean line.
      const lineEnd = lineEndAt(text, to);
      const insert = '\n' + indent;
      const caret = lineStart + insert.length;
      return { from: lineStart, to: lineEnd, insert, selectionStart: caret, selectionEnd: caret };
    }
    const marker = /^\d/.test(list[1]) ? String(Number.parseInt(list[1], 10) + 1) + list[1].slice(-1) : list[1];
    const task = list[3] ? '[ ] ' : '';
    const insert = '\n' + indent + marker + (list[2] || ' ') + task;
    return { from, to, insert, selectionStart: from + insert.length, selectionEnd: from + insert.length };
  }

  const quote = /^(>[ \t]?)(.*)$/.exec(contentBefore);
  if (quote) {
    if (!quote[2].trim()) {
      const lineEnd = lineEndAt(text, to);
      const insert = '\n' + indent;
      const caret = lineStart + insert.length;
      return { from: lineStart, to: lineEnd, insert, selectionStart: caret, selectionEnd: caret };
    }
    const insert = '\n' + indent + quote[1];
    return { from, to, insert, selectionStart: from + insert.length, selectionEnd: from + insert.length };
  }

  const trimmed = contentBefore.replace(/[ \t]+$/, '');
  const extra = /[{[(:]$/.test(trimmed) ? '  ' : '';
  const insert = '\n' + indent + extra;
  return { from, to, insert, selectionStart: from + insert.length, selectionEnd: from + insert.length };
}

/** Tab / Shift+Tab: insert spaces at a caret, or indent/outdent selected lines. */
export function computeTabEdit(text: string, start: number, end: number, outdent: boolean): TextEdit {
  const from = Math.max(0, Math.min(text.length, start));
  const to = Math.max(from, Math.min(text.length, end));
  const selected = to > from;
  if (!selected) {
    if (outdent) {
      const lineStart = lineStartAt(text, from);
      const before = text.slice(lineStart, from);
      const removable = /^(\t| {1,2})/.exec(before.slice(0, 2));
      if (!removable) return { from, to, insert: '', selectionStart: from, selectionEnd: from };
      const removeCount = removable[0].length;
      return {
        from: lineStart,
        to: lineStart + removeCount,
        insert: '',
        selectionStart: from - removeCount,
        selectionEnd: from - removeCount,
      };
    }
    const insert = '  ';
    return { from, to, insert, selectionStart: from + 2, selectionEnd: from + 2 };
  }

  const firstLineStart = lineStartAt(text, from);
  // A selection ending exactly at the start of a line should not indent that line.
  const effectiveEnd = text[to - 1] === '\n' ? to - 1 : to;
  const lastLineEnd = lineEndAt(text, effectiveEnd);
  const block = text.slice(firstLineStart, lastLineEnd);
  const lines = block.split('\n');
  let deltaFirst = 0;
  let deltaLast = 0;
  const nextLines = lines.map((line, index) => {
    if (!outdent) {
      const changed = line.length ? '  ' + line : line;
      const delta = changed.length - line.length;
      if (index === 0) deltaFirst = delta;
      if (index === lines.length - 1) deltaLast = delta;
      return changed;
    }
    const match = /^(\t| {1,2})/.exec(line);
    const removeCount = match ? match[0].length : 0;
    const changed = line.slice(removeCount);
    const delta = changed.length - line.length;
    if (index === 0) deltaFirst = delta;
    if (index === lines.length - 1) deltaLast = delta;
    return changed;
  });
  const insert = nextLines.join('\n');
  return {
    from: firstLineStart,
    to: lastLineEnd,
    insert,
    selectionStart: Math.max(firstLineStart, from + deltaFirst),
    selectionEnd: Math.max(firstLineStart, to + deltaFirst + deltaLast),
  };
}

const BRACKET_PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const BRACKET_OPENERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

/** Matching bracket pair at (or immediately before) the caret, if any. */
export function bracketMatchAt(text: string, offset: number): { open: number; close: number } | null {
  const pos = Math.max(0, Math.min(text.length, offset));
  const tryFind = (index: number): { open: number; close: number } | null => {
    const ch = text[index];
    if (!ch) return null;
    if (BRACKET_PAIRS[ch]) {
      let depth = 0;
      for (let i = index; i < text.length; i += 1) {
        const c = text[i];
        if (c === '\\') { i += 1; continue; }
        if (c === ch) depth += 1;
        else if (c === BRACKET_PAIRS[ch]) {
          depth -= 1;
          if (depth === 0) return { open: index, close: i };
        }
      }
      return null;
    }
    const opener = BRACKET_OPENERS[ch];
    if (opener) {
      let depth = 0;
      for (let i = index; i >= 0; i -= 1) {
        const c = text[i];
        if (c === ch) depth += 1;
        else if (c === opener) {
          depth -= 1;
          if (depth === 0) return { open: i, close: index };
        }
      }
      return null;
    }
    return null;
  };
  return tryFind(pos) ?? tryFind(pos - 1);
}

/**
 * Auto-pairing for brackets and quotes: returns the edit to apply instead of
 * the browser's default insertion, or null to let the default happen.
 */
export function computeAutoPairEdit(text: string, start: number, end: number, char: string): TextEdit | null {
  const from = Math.max(0, Math.min(text.length, start));
  const to = Math.max(from, Math.min(text.length, end));
  const opener = BRACKET_PAIRS[char];
  if (opener) {
    if (from !== to) {
      const insert = char + text.slice(from, to) + opener;
      return { from, to, insert, selectionStart: from + 1, selectionEnd: to + 1 };
    }
    const insert = char + opener;
    return { from, to, insert, selectionStart: from + 1, selectionEnd: from + 1 };
  }
  const closing = BRACKET_OPENERS[char];
  if (closing && from === to && text[from] === char) {
    // Typing over an auto-inserted closing bracket just moves past it.
    return { from, to: from + 1, insert: '', selectionStart: from + 1, selectionEnd: from + 1 };
  }
  if (char === '"' || char === "'" || char === '`') {
    if (from !== to) {
      const insert = char + text.slice(from, to) + char;
      return { from, to, insert, selectionStart: from + 1, selectionEnd: to + 1 };
    }
    if (text[from] === char) {
      return { from, to: from + 1, insert: '', selectionStart: from + 1, selectionEnd: from + 1 };
    }
    const before = text[from - 1] ?? '';
    if (before && /[A-Za-z0-9_]/.test(before) && char !== '`') return null; // apostrophes inside words
    const insert = char + char;
    return { from, to, insert, selectionStart: from + 1, selectionEnd: from + 1 };
  }
  return null;
}

/** All non-overlapping matches of a literal query string. */
export function findMatches(text: string, query: string, caseSensitive = false): TextMatch[] {
  if (!query) return [];
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: TextMatch[] = [];
  let index = 0;
  while (index <= haystack.length) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) break;
    matches.push({ start: found, end: found + query.length });
    index = found + Math.max(1, needle.length);
  }
  return matches;
}

export function replaceMatch(text: string, match: TextMatch, replacement: string): string {
  return text.slice(0, match.start) + replacement + text.slice(match.end);
}

export function replaceAllMatches(
  text: string,
  query: string,
  replacement: string,
  caseSensitive = false
): { text: string; count: number } {
  const matches = findMatches(text, query, caseSensitive);
  if (!matches.length) return { text, count: 0 };
  let out = '';
  let cursor = 0;
  for (const match of matches) {
    out += text.slice(cursor, match.start) + replacement;
    cursor = match.end;
  }
  out += text.slice(cursor);
  return { text: out, count: matches.length };
}

export interface BracketBalance {
  balanced: boolean;
  message: string;
}

/** Lightweight balance check for diagnostic hints (ignores fenced code blocks). */
export function checkBracketBalance(text: string): BracketBalance {
  const stripped = text.replace(/^( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[ \t]*$/gm, '');
  const stack: string[] = [];
  let inFence = false;
  for (const line of stripped.split('\n')) {
    if (/^( {0,3})(`{3,}|~{3,})/.test(line)) inFence = !inFence;
    if (inFence) continue;
  }
  let quote: string | null = null;
  for (let index = 0; index < stripped.length; index += 1) {
    const ch = stripped[index];
    if (ch === '\\') { index += 1; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '`' || ch === '"' || ch === "'") {
      // Only treat quotes as pairs when they look balanced; apostrophes in prose are common.
      const rest = stripped.slice(index + 1);
      if (rest.includes(ch)) quote = ch;
      continue;
    }
    if (BRACKET_PAIRS[ch]) stack.push(ch);
    else if (BRACKET_OPENERS[ch]) {
      const expected = BRACKET_OPENERS[ch];
      if (stack[stack.length - 1] !== expected) {
        return { balanced: false, message: 'Unmatched “' + ch + '”.' };
      }
      stack.pop();
    }
  }
  if (stack.length) return { balanced: false, message: 'Unclosed “' + stack[stack.length - 1] + '”.' };
  return { balanced: true, message: '' };
}
