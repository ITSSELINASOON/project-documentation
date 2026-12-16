/*
 * Syntax highlighting for code blocks.
 *
 * highlight.js ships larger grammars on the side; lowlight's "common" bundle
 * already covers the languages the documentation uses most, and the rest are
 * registered explicitly here so the language picker always highlights.
 */
import { createLowlight, common } from 'lowlight';
import lua from 'highlight.js/lib/languages/lua';
import typescript from 'highlight.js/lib/languages/typescript';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import markdown from 'highlight.js/lib/languages/markdown';

export const lowlight = createLowlight(common);

const grammars: Record<string, unknown> = {
  lua,
  typescript,
  javascript,
  json,
  bash,
  css,
  xml,
  markdown,
};

for (const name of Object.keys(grammars)) {
  try {
    if (!lowlight.registered(name)) lowlight.register(name, grammars[name] as never);
  } catch {
    /* already registered by the common bundle */
  }
}

// The parser stores GFM fence info verbatim, so 'html' must resolve to a grammar.
try {
  if (!lowlight.registered('html')) lowlight.register('html', xml as never);
} catch {
  /* ignore */
}

export interface CodeLanguageOption {
  value: string;
  label: string;
}

/** Fence info strings used by the console; Plain maps to a null language. */
export const CODE_LANGUAGES: CodeLanguageOption[] = [
  { value: '', label: 'Plain text' },
  { value: 'lua', label: 'Lua' },
  { value: 'typescript', label: 'TypeScript' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'json', label: 'JSON' },
  { value: 'bash', label: 'Shell' },
  { value: 'html', label: 'HTML' },
  { value: 'css', label: 'CSS' },
  { value: 'markdown', label: 'Markdown' },
];

export const CODE_LANGUAGE_VALUES = CODE_LANGUAGES.map((entry) => entry.value).filter((value) => value !== '');
