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
import python from 'highlight.js/lib/languages/python';
import yaml from 'highlight.js/lib/languages/yaml';
import powershell from 'highlight.js/lib/languages/powershell';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import java from 'highlight.js/lib/languages/java';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';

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
  python,
  yaml,
  powershell,
  c,
  cpp,
  csharp,
  java,
  rust,
  sql,
};

for (const name of Object.keys(grammars)) {
  try {
    if (!lowlight.registered(name)) lowlight.register(name, grammars[name] as never);
  } catch {
    /* already registered by the common bundle */
  }
}

// Fence aliases that differ from the highlight.js grammar name, or that
// documentation authors expect to work (Luau is a Lua dialect for highlighting).
const aliases: Array<[string, unknown]> = [
  ['html', xml],
  ['luau', lua],
  ['sh', bash],
  ['shell', bash],
  ['ts', typescript],
  ['js', javascript],
  ['yml', yaml],
  ['ps1', powershell],
  ['c++', cpp],
  ['cs', csharp],
  ['rs', rust],
  ['md', markdown],
];
for (const [name, grammar] of aliases) {
  try {
    if (!lowlight.registered(name)) lowlight.register(name, grammar as never);
  } catch {
    /* ignore */
  }
}

export interface CodeLanguageOption {
  value: string;
  label: string;
}

/** Fence info strings used by the console; Plain maps to a null language. */
export const CODE_LANGUAGES: CodeLanguageOption[] = [
  { value: '', label: 'Plain text' },
  { value: 'luau', label: 'Luau' },
  { value: 'lua', label: 'Lua' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'typescript', label: 'TypeScript' },
  { value: 'python', label: 'Python' },
  { value: 'html', label: 'HTML' },
  { value: 'css', label: 'CSS' },
  { value: 'json', label: 'JSON' },
  { value: 'yaml', label: 'YAML' },
  { value: 'bash', label: 'Bash' },
  { value: 'powershell', label: 'PowerShell' },
  { value: 'c', label: 'C' },
  { value: 'cpp', label: 'C++' },
  { value: 'csharp', label: 'C#' },
  { value: 'java', label: 'Java' },
  { value: 'rust', label: 'Rust' },
  { value: 'sql', label: 'SQL' },
  { value: 'markdown', label: 'Markdown' },
];

export const CODE_LANGUAGE_VALUES = CODE_LANGUAGES.map((entry) => entry.value).filter((value) => value !== '');
