/*
 * Workspace UI state helpers (Phases 15/16): browser-local preferences,
 * dashboard widget registry, keyboard shortcuts and command-palette logic.
 *
 * Everything here is pure data plus an injected Storage-like object. No module
 * reads the DOM or browser storage on its own, so the same helpers run in the
 * admin shell and in Node tests.
 */
import {
  DEFAULT_WORKSPACE_PREFERENCES,
  type CmsPermission,
  type CommandItem,
  type WorkspacePreferences,
} from './models.ts';

/* ------------------------------------------------------ dashboard registry */

export interface DashboardWidgetDef {
  id: string;
  label: string;
  description: string;
  defaultVisible: boolean;
}

/** Registry for the default dashboard widgets, in default display order. */
export const DASHBOARD_WIDGETS: DashboardWidgetDef[] = [
  { id: 'publishing', label: 'Publishing', description: 'Latest workflow runs, deployments and build status.', defaultVisible: true },
  { id: 'health', label: 'Content health', description: 'Broken links, missing metadata and other page issues.', defaultVisible: true },
  { id: 'recent-documents', label: 'Recent documents', description: 'Pages you opened recently in the studio.', defaultVisible: true },
  { id: 'reviews', label: 'Reviews', description: 'Open review requests waiting for attention.', defaultVisible: true },
  { id: 'drafts', label: 'Drafts', description: 'Unpublished local and saved drafts.', defaultVisible: true },
  { id: 'analytics', label: 'Analytics', description: 'Traffic overview for the configured analytics provider.', defaultVisible: true },
  { id: 'assets', label: 'Assets', description: 'Images and media stored in the repository.', defaultVisible: true },
  { id: 'activity', label: 'Activity', description: 'Recent edits, publishes and configuration changes.', defaultVisible: true },
  { id: 'projects', label: 'Projects', description: 'Documentation projects and their page counts.', defaultVisible: true },
];

const WIDGET_IDS: readonly string[] = DASHBOARD_WIDGETS.map((widget) => widget.id);

/* ------------------------------------------------------------- preferences */

export type PreferencesStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const WORKSPACE_PREFS_KEY = 'vw.docs.workspace-prefs';
export const MAX_RECENT_ITEMS = 12;

const DENSITIES = ['comfortable', 'compact'] as const;
const FONT_SIZES = ['small', 'medium', 'large'] as const;
const EDITOR_WIDTHS = ['narrow', 'wide'] as const;
const EDITOR_MODES = ['edit', 'source', 'preview'] as const;

const MAX_PATH_LENGTH = 400;
const MAX_COMMAND_ID_LENGTH = 120;

type Density = WorkspacePreferences['density'];
type FontSize = WorkspacePreferences['fontSize'];
type EditorWidth = WorkspacePreferences['editorWidth'];
type EditorMode = WorkspacePreferences['defaultEditorMode'];

function pickAllowed<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function freshDefaults(): WorkspacePreferences {
  return {
    ...DEFAULT_WORKSPACE_PREFERENCES,
    dashboardWidgets: [...DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets],
    hiddenWidgets: [...DEFAULT_WORKSPACE_PREFERENCES.hiddenWidgets],
    recentDocuments: [...DEFAULT_WORKSPACE_PREFERENCES.recentDocuments],
    recentCommands: [...DEFAULT_WORKSPACE_PREFERENCES.recentCommands],
  };
}

/** Keep a full, de-duplicated widget order: known ids first, missing ids appended in default order. */
function normalizeWidgetOrder(value: unknown, fallback: readonly string[]): string[] {
  const source = Array.isArray(value) ? value : fallback;
  const order: string[] = [];
  for (const item of source) {
    if (typeof item === 'string' && WIDGET_IDS.includes(item) && !order.includes(item)) order.push(item);
  }
  for (const id of WIDGET_IDS) {
    if (!order.includes(id)) order.push(id);
  }
  return order;
}

function normalizeHiddenWidgets(value: unknown, fallback: readonly string[]): string[] {
  const source = Array.isArray(value) ? value : fallback;
  const hidden: string[] = [];
  for (const item of source) {
    if (typeof item === 'string' && WIDGET_IDS.includes(item) && !hidden.includes(item)) hidden.push(item);
  }
  return hidden;
}

function cleanStringList(value: unknown, fallback: readonly string[], maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLength || list.includes(trimmed)) continue;
    list.push(trimmed);
    if (list.length >= maxItems) break;
  }
  return list;
}

/**
 * Coerce arbitrary stored data into valid preferences. Invalid or missing
 * fields fall back to `base` field by field, so corrupt storage never throws
 * and partial patches keep the current values.
 */
function normalizePreferences(value: unknown, base: WorkspacePreferences): WorkspacePreferences {
  const record =
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  return {
    density: pickAllowed<Density>(record.density, DENSITIES, base.density),
    fontSize: pickAllowed<FontSize>(record.fontSize, FONT_SIZES, base.fontSize),
    editorWidth: pickAllowed<EditorWidth>(record.editorWidth, EDITOR_WIDTHS, base.editorWidth),
    defaultEditorMode: pickAllowed<EditorMode>(record.defaultEditorMode, EDITOR_MODES, base.defaultEditorMode),
    editorFontSize: pickAllowed<FontSize>(record.editorFontSize, FONT_SIZES, base.editorFontSize),
    dashboardWidgets: normalizeWidgetOrder(record.dashboardWidgets, base.dashboardWidgets),
    hiddenWidgets: normalizeHiddenWidgets(record.hiddenWidgets, base.hiddenWidgets),
    recentDocuments: cleanStringList(record.recentDocuments, base.recentDocuments, MAX_RECENT_ITEMS, MAX_PATH_LENGTH),
    recentCommands: cleanStringList(record.recentCommands, base.recentCommands, MAX_RECENT_ITEMS, MAX_COMMAND_ID_LENGTH),
    sidebarCollapsed: typeof record.sidebarCollapsed === 'boolean' ? record.sidebarCollapsed : base.sidebarCollapsed,
  };
}

/** Load preferences, merging a stored partial over the defaults. Never throws. */
export function loadPreferences(storage: PreferencesStorage): WorkspacePreferences {
  let raw: string | null = null;
  try {
    raw = storage.getItem(WORKSPACE_PREFS_KEY);
  } catch {
    raw = null;
  }
  if (typeof raw !== 'string' || !raw.trim()) return normalizePreferences(undefined, DEFAULT_WORKSPACE_PREFERENCES);
  try {
    return normalizePreferences(JSON.parse(raw), DEFAULT_WORKSPACE_PREFERENCES);
  } catch {
    return normalizePreferences(undefined, DEFAULT_WORKSPACE_PREFERENCES);
  }
}

/** Persist sanitized preferences. Returns false when storage rejects the write (for example quota). */
export function savePreferences(storage: PreferencesStorage, prefs: WorkspacePreferences): boolean {
  try {
    const clean = normalizePreferences(prefs, DEFAULT_WORKSPACE_PREFERENCES);
    storage.setItem(WORKSPACE_PREFS_KEY, JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}

/** Merge a partial patch over stored preferences, persist it and return the sanitized result. */
export function updatePreferences(
  storage: PreferencesStorage,
  patch: Partial<WorkspacePreferences>
): WorkspacePreferences {
  const current = loadPreferences(storage);
  const merged: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value;
  }
  const next = normalizePreferences(merged, current);
  savePreferences(storage, next);
  return next;
}

/** Clear stored preferences and return fresh defaults. */
export function resetPreferences(storage: PreferencesStorage): WorkspacePreferences {
  try {
    storage.removeItem(WORKSPACE_PREFS_KEY);
  } catch {
    // Ignore storage failures; callers still get usable defaults.
  }
  return freshDefaults();
}

function pushRecent(list: readonly string[], value: string, maxLength: number): string[] | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return [trimmed, ...list.filter((item) => item !== trimmed)].slice(0, MAX_RECENT_ITEMS);
}

/** Move a document path to the front of recent documents (pure). */
export function recordRecentDocument(prefs: WorkspacePreferences, path: string): WorkspacePreferences {
  const next = pushRecent(prefs.recentDocuments, path, MAX_PATH_LENGTH);
  return next ? { ...prefs, recentDocuments: next } : prefs;
}

/** Move a command id to the front of recent commands (pure). */
export function recordRecentCommand(prefs: WorkspacePreferences, commandId: string): WorkspacePreferences {
  const next = pushRecent(prefs.recentCommands, commandId, MAX_COMMAND_ID_LENGTH);
  return next ? { ...prefs, recentCommands: next } : prefs;
}

/* ---------------------------------------------------------- widget helpers */

/** Visible widget ids in display order: unknown ids ignored, hidden removed, missing known ids appended. */
export function visibleWidgetIds(prefs: WorkspacePreferences): string[] {
  const order = normalizeWidgetOrder(prefs.dashboardWidgets, DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);
  const hidden = new Set(normalizeHiddenWidgets(prefs.hiddenWidgets, []));
  return order.filter((id) => !hidden.has(id));
}

/** Visible dashboard widget definitions in display order. */
export function visibleDashboardWidgets(prefs: WorkspacePreferences): DashboardWidgetDef[] {
  const byId = new Map(DASHBOARD_WIDGETS.map((widget) => [widget.id, widget] as const));
  const visible: DashboardWidgetDef[] = [];
  for (const id of visibleWidgetIds(prefs)) {
    const widget = byId.get(id);
    if (widget) visible.push(widget);
  }
  return visible;
}

/**
 * Reorder within the full widget list (hidden widgets included), clamping at
 * the ends. Returns a new preferences object; unknown ids or non-finite deltas
 * leave the order unchanged.
 */
export function moveWidget(prefs: WorkspacePreferences, id: string, delta: number): WorkspacePreferences {
  const order = normalizeWidgetOrder(prefs.dashboardWidgets, DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);
  const from = order.indexOf(id);
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  if (from < 0 || step === 0) return { ...prefs, dashboardWidgets: order };
  const to = Math.min(order.length - 1, Math.max(0, from + step));
  if (to !== from) {
    const [item] = order.splice(from, 1);
    order.splice(to, 0, item);
  }
  return { ...prefs, dashboardWidgets: order };
}

/**
 * Reorder the visible widgets by their indices in visibleDashboardWidgets().
 * Hidden ids keep their relative order and are placed after the visible ids
 * (so showing one later appends it at the end of the visible order). Out-of-
 * range indices leave preferences unchanged.
 */
export function reorderDashboardWidgets(
  prefs: WorkspacePreferences,
  fromIndex: number,
  toIndex: number
): WorkspacePreferences {
  const full = normalizeWidgetOrder(prefs.dashboardWidgets, DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);
  const hidden = new Set(normalizeHiddenWidgets(prefs.hiddenWidgets, []));
  const visible = full.filter((id) => !hidden.has(id));
  if (!Number.isInteger(fromIndex) || !Number.isInteger(toIndex)) return prefs;
  if (fromIndex < 0 || toIndex < 0 || fromIndex >= visible.length || toIndex >= visible.length) return prefs;
  if (fromIndex === toIndex) return { ...prefs, dashboardWidgets: full };
  const [moved] = visible.splice(fromIndex, 1);
  visible.splice(toIndex, 0, moved);
  return { ...prefs, dashboardWidgets: [...visible, ...full.filter((id) => hidden.has(id))] };
}

/** Hide or show a known widget. Unknown ids are ignored; hidden state never removes order. */
export function setWidgetVisible(prefs: WorkspacePreferences, id: string, visible: boolean): WorkspacePreferences {
  if (!WIDGET_IDS.includes(id)) return prefs;
  const hidden = normalizeHiddenWidgets(prefs.hiddenWidgets, []);
  const nextHidden = visible ? hidden.filter((item) => item !== id) : hidden.includes(id) ? hidden : [...hidden, id];
  return { ...prefs, hiddenWidgets: nextHidden };
}

/* --------------------------------------------------------------- shortcuts */

export type ShortcutScope = 'global' | 'editor' | 'studio';

export interface ShortcutDef {
  id: string;
  label: string;
  /** Canonical binding: modifiers joined with '+', last token is the key. 'Mod' means Ctrl or Meta (⌘). */
  keys: string;
  description?: string;
  /**
   * Where the binding is active:
   * - 'global': everywhere, including inputs and editors.
   * - 'editor': everywhere, including inputs and editors (editor-owned combos).
   * - 'studio': studio chrome only; ignored while focus is in an editable target.
   * Defaults to 'global'.
   */
  scope?: ShortcutScope;
}

export const SHORTCUTS: ShortcutDef[] = [
  {
    id: 'command-palette',
    label: 'Command palette',
    keys: 'Mod+K',
    description: 'Open the command palette (the visual editor link dialog uses Mod+Shift+K).',
    scope: 'studio',
  },
  {
    id: 'global-search',
    label: 'Search everything',
    keys: 'Mod+Shift+F',
    description: 'Search pages, assets and CMS records.',
    scope: 'studio',
  },
  {
    id: 'save',
    label: 'Save draft',
    keys: 'Mod+S',
    description: 'Save the current draft (handled by the admin shell).',
    scope: 'global',
  },
  {
    id: 'new-document',
    label: 'New document',
    keys: 'Mod+Alt+N',
    description: 'Create a new document.',
    scope: 'studio',
  },
  {
    id: 'history',
    label: 'Revision history',
    keys: 'Mod+Alt+H',
    description: 'Open revision history for the current page.',
    scope: 'studio',
  },
  {
    id: 'outline',
    label: 'Toggle outline',
    keys: 'Mod+Shift+O',
    description: 'Show or hide the document outline.',
    scope: 'studio',
  },
  {
    id: 'editor-mode-toggle',
    label: 'Switch editor mode',
    keys: 'Mod+Alt+M',
    description: 'Switch between visual, source and preview editor modes.',
    scope: 'editor',
  },
  {
    id: 'shortcuts-help',
    label: 'Keyboard shortcuts',
    keys: '?',
    description: 'Show the keyboard shortcut list when not typing in a field.',
    scope: 'studio',
  },
];

export interface ShortcutInput {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  /** Legacy keyCode; 229 means an IME composition event on some browsers. */
  keyCode?: number;
  /** Lower-case tag name of the event target (input, textarea, select, ...). */
  targetTag?: string;
  /** True when the target is contenteditable or inside the editor/another editable surface. */
  targetEditable?: boolean;
}

interface ParsedShortcut {
  key: string;
  mod: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

function parseShortcutKeys(keys: string): ParsedShortcut {
  const parts = String(keys)
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  const key = parts.pop() ?? '';
  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  for (const part of parts) {
    const token = part.toLowerCase();
    if (token === 'mod') mod = true;
    else if (token === 'ctrl' || token === 'control') ctrl = true;
    else if (token === 'alt' || token === 'option') alt = true;
    else if (token === 'shift') shift = true;
  }
  return { key, mod, ctrl, alt, shift };
}

/**
 * Format a binding for display. `mac` switches to Apple symbols (⌘K, ⇧⌘F);
 * otherwise Ctrl/Alt/Shift names are used. Pure: pass the platform explicitly.
 */
export function formatShortcut(shortcut: ShortcutDef | string, mac = false): string {
  const parsed = parseShortcutKeys(typeof shortcut === 'string' ? shortcut : shortcut.keys);
  const key = parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key;
  const wantCtrl = parsed.mod || parsed.ctrl;
  if (mac) {
    let prefix = '';
    if (parsed.ctrl) prefix += '⌃';
    if (parsed.alt) prefix += '⌥';
    if (parsed.shift) prefix += '⇧';
    if (parsed.mod) prefix += '⌘';
    return prefix + key;
  }
  const parts: string[] = [];
  if (wantCtrl) parts.push('Ctrl');
  if (parsed.alt) parts.push('Alt');
  if (parsed.shift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}

function isEditableTarget(input: ShortcutInput): boolean {
  if (input.targetEditable === true) return true;
  const tag = typeof input.targetTag === 'string' ? input.targetTag.trim().toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'contenteditable' || tag === 'true';
}

/**
 * Match a keyboard event against the registry. Rules:
 * - Composing events (isComposing or keyCode 229) never match.
 * - Modifiers must match exactly; Mod accepts Ctrl or Meta (⌘), so Ctrl+K and
 *   Meta+K both match Mod+K, while extra Alt/Shift/Ctrl+Meta combos do not.
 * - Single symbol keys such as '?' ignore Shift because the symbol already
 *   implies it on most layouts.
 * - 'studio' scoped shortcuts are ignored when focus is in an editable target;
 *   'global' and 'editor' shortcuts still fire there. This keeps Mod+K as the
 *   editor's link shortcut while focus is inside the editor.
 */
export function matchShortcut(input: ShortcutInput, shortcuts: readonly ShortcutDef[] = SHORTCUTS): ShortcutDef | null {
  if (!input || input.isComposing === true || input.keyCode === 229) return null;
  const key = typeof input.key === 'string' ? input.key : '';
  if (!key) return null;

  const lowerKey = key.toLowerCase();
  const ctrl = input.ctrlKey === true;
  const meta = input.metaKey === true;
  const alt = input.altKey === true;
  const shift = input.shiftKey === true;
  const editable = isEditableTarget(input);

  for (const shortcut of shortcuts) {
    const parsed = parseShortcutKeys(shortcut.keys);
    if (parsed.key.toLowerCase() !== lowerKey) continue;
    const wantsMod = parsed.mod || parsed.ctrl;
    if (wantsMod !== (ctrl || meta)) continue;
    if (parsed.alt !== alt) continue;
    const symbolKey = /^[^a-z0-9]$/i.test(parsed.key);
    if (!symbolKey && parsed.shift !== shift) continue;
    if (symbolKey && parsed.shift && !shift) continue;
    const scope: ShortcutScope = shortcut.scope ?? 'global';
    if (editable && scope === 'studio') continue;
    return shortcut;
  }
  return null;
}

/* --------------------------------------------------------- command palette */

export const COMMAND_CATEGORIES = [
  'Navigate',
  'Workspace',
  'Document',
  'Publishing',
  'Quality',
  'Content',
  'Insights',
  'Automation',
  'View',
] as const;

export type CommandCategory = (typeof COMMAND_CATEGORIES)[number];

/** Permission gate used by the palette; receives undefined for ungated commands. */
export type CommandPermissionCheck = (permission: CmsPermission | undefined) => boolean;

export interface CommandGroup {
  category: string;
  commands: CommandItem[];
}

function allowAll(): boolean {
  return true;
}

/** Locale-independent comparison so ordering is identical across machines. */
function compareText(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl) return al < bl ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function categoryRank(category: string): number {
  const index = (COMMAND_CATEGORIES as readonly string[]).indexOf(category);
  return index >= 0 ? index : COMMAND_CATEGORIES.length;
}

interface MatchWeights {
  exact: number;
  prefix: number;
  word: number;
  substring: number;
}

function fieldMatchScore(haystack: string, needle: string, weights: MatchWeights): number {
  if (!haystack || !needle) return 0;
  if (haystack === needle) return weights.exact;
  if (haystack.startsWith(needle)) return weights.prefix;
  let matched = false;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    matched = true;
    // A word start is an occurrence at the beginning or after a non-alphanumeric character.
    if (at === 0 || !/[a-z0-9]/.test(haystack[at - 1])) return weights.word;
    from = at + 1;
  }
  return matched ? weights.substring : 0;
}

const COMMAND_TITLE_WEIGHTS: MatchWeights = { exact: 120, prefix: 90, word: 70, substring: 45 };
const COMMAND_KEYWORD_WEIGHTS: MatchWeights = { exact: 40, prefix: 32, word: 24, substring: 15 };
const COMMAND_CATEGORY_WEIGHTS: MatchWeights = { exact: 22, prefix: 18, word: 12, substring: 6 };

function scoreCommand(command: CommandItem, tokens: readonly string[]): number {
  if (tokens.length === 0) return 0;
  const title = (command.title || '').toLowerCase();
  const category = (command.category || '').toLowerCase();
  const keywords = Array.isArray(command.keywords) ? command.keywords.map((keyword) => keyword.toLowerCase()) : [];
  let total = 0;
  for (const token of tokens) {
    let best = fieldMatchScore(title, token, COMMAND_TITLE_WEIGHTS);
    if (best < COMMAND_KEYWORD_WEIGHTS.exact) {
      for (const keyword of keywords) {
        const score = fieldMatchScore(keyword, token, COMMAND_KEYWORD_WEIGHTS);
        if (score > best) best = score;
      }
    }
    if (best < COMMAND_CATEGORY_WEIGHTS.exact) {
      const score = fieldMatchScore(category, token, COMMAND_CATEGORY_WEIGHTS);
      if (score > best) best = score;
    }
    if (best === 0) return -1;
    total += best;
  }
  return total;
}

/**
 * Filter and rank commands for a palette query. Every whitespace-separated
 * token must match the title, keywords or category; the score prefers title
 * exact > prefix > word start > substring, then keywords, then category.
 * Results sort by score descending, then title, then id. An empty query keeps
 * all permitted commands in title order (score 0).
 */
export function filterCommands(
  commands: readonly CommandItem[],
  query: string,
  can: CommandPermissionCheck = allowAll
): CommandItem[] {
  const tokens = String(query ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const uniqueTokens = tokens.filter((token, index) => tokens.indexOf(token) === index);
  const ranked: Array<{ command: CommandItem; score: number }> = [];
  for (const command of commands) {
    if (!can(command.permission)) continue;
    const score = scoreCommand(command, uniqueTokens);
    if (score < 0) continue;
    ranked.push({ command, score });
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      compareText(a.command.title, b.command.title) ||
      compareText(a.command.id, b.command.id)
  );
  return ranked.map((entry) => entry.command);
}

/**
 * Group permitted commands by category in COMMAND_CATEGORIES order, unknown
 * categories after those alphabetically. Order inside each group is preserved,
 * so pass the filtered list from filterCommands() to keep relevance ranking.
 */
export function groupCommands(
  commands: readonly CommandItem[],
  can: CommandPermissionCheck = allowAll
): CommandGroup[] {
  const groups = new Map<string, CommandItem[]>();
  for (const command of commands) {
    if (!can(command.permission)) continue;
    const list = groups.get(command.category);
    if (list) list.push(command);
    else groups.set(command.category, [command]);
  }
  const categories = [...groups.keys()].sort((a, b) => categoryRank(a) - categoryRank(b) || compareText(a, b));
  return categories.map((category) => ({ category, commands: groups.get(category) as CommandItem[] }));
}

/** Clamp a selection index to [0, length - 1]; returns -1 for an empty list. */
export function clampSelection(index: number, length: number): number {
  const count = Math.floor(length);
  if (!Number.isFinite(count) || count <= 0) return -1;
  if (!Number.isFinite(index)) return 0;
  return Math.min(count - 1, Math.max(0, Math.trunc(index)));
}

/**
 * Move a palette selection by `delta`, wrapping at both ends. From "nothing
 * selected" (-1), a positive delta selects the first item and a negative delta
 * selects the last. Returns -1 for an empty list.
 */
export function moveSelection(index: number, delta: number, length: number): number {
  const count = Math.floor(length);
  if (!Number.isFinite(count) || count <= 0) return -1;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const start = Number.isFinite(index) ? Math.trunc(index) : 0;
  const base = start < 0 ? (step > 0 ? -1 : 0) : Math.min(count - 1, start);
  return (((base + step) % count) + count) % count;
}

/** Record a palette command use in recentCommands (alias of recordRecentCommand). */
export function recordCommandUse(prefs: WorkspacePreferences, commandId: string): WorkspacePreferences {
  return recordRecentCommand(prefs, commandId);
}

/* ------------------------------------------------------------- style vars */

export interface WorkspaceCssVars {
  /** Spacing multiplier for CSS `calc()`; '1' comfortable, '0.8' compact. */
  '--ad-density': string;
  /** Base admin font size, e.g. '14px'. */
  '--ad-font-size': string;
  /** Maximum editor column width, e.g. '48rem' or '100%'. */
  '--ad-editor-width': string;
}

const FONT_SIZE_VALUES: Record<FontSize, string> = { small: '13px', medium: '14px', large: '16px' };
const EDITOR_WIDTH_VALUES: Record<EditorWidth, string> = { narrow: '48rem', wide: '100%' };

/** CSS custom properties for the admin shell, derived from workspace preferences. */
export function workspaceCssVars(prefs: WorkspacePreferences): WorkspaceCssVars {
  return {
    '--ad-density': prefs.density === 'compact' ? '0.8' : '1',
    '--ad-font-size': FONT_SIZE_VALUES[prefs.fontSize] ?? FONT_SIZE_VALUES.medium,
    '--ad-editor-width': EDITOR_WIDTH_VALUES[prefs.editorWidth] ?? EDITOR_WIDTH_VALUES.wide,
  };
}
