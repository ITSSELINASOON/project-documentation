import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_WORKSPACE_PREFERENCES,
  type ActivityEvent,
  type CmsPermission,
  type CmsSnippet,
  type CmsTemplate,
  type CommandItem,
  type DocumentComment,
  type RedirectRule,
  type ReusableBlock,
  type ReviewRequest,
  type SearchDoc,
  type SearchFilters,
  type WorkspacePreferences,
} from '../src/lib/cms/models.ts';
import {
  COMMAND_CATEGORIES,
  DASHBOARD_WIDGETS,
  MAX_RECENT_ITEMS,
  SHORTCUTS,
  WORKSPACE_PREFS_KEY,
  clampSelection,
  filterCommands,
  formatShortcut,
  groupCommands,
  loadPreferences,
  matchShortcut,
  moveSelection,
  moveWidget,
  recordCommandUse,
  recordRecentCommand,
  recordRecentDocument,
  reorderDashboardWidgets,
  resetPreferences,
  savePreferences,
  setWidgetVisible,
  updatePreferences,
  visibleDashboardWidgets,
  visibleWidgetIds,
  workspaceCssVars,
  type PreferencesStorage,
  type ShortcutDef,
} from '../src/lib/cms/workspace.ts';
import {
  buildSearchIndex,
  buildSnippet,
  searchDocuments,
  tokenizeQuery,
} from '../src/lib/cms/search.ts';

/* ============================================================ preferences */

function memoryStorage(initial: Record<string, string> = {}): PreferencesStorage & { map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, String(value));
    },
    removeItem(key: string): void {
      map.delete(key);
    },
  };
}

test('loadPreferences returns fresh defaults when storage is empty', () => {
  const storage = memoryStorage();
  const prefs = loadPreferences(storage);
  assert.deepEqual(prefs, DEFAULT_WORKSPACE_PREFERENCES);
  assert.equal(WORKSPACE_PREFS_KEY, 'vw.docs.workspace-prefs');
  // Mutating the returned object must not leak into defaults or later loads.
  prefs.dashboardWidgets.push('bogus');
  prefs.hiddenWidgets.push('health');
  prefs.recentDocuments.push('x.md');
  assert.deepEqual(loadPreferences(storage), DEFAULT_WORKSPACE_PREFERENCES);
  assert.deepEqual(DEFAULT_WORKSPACE_PREFERENCES.recentDocuments, []);
  assert.equal(DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets.length, 9);
});

test('loadPreferences merges a stored partial and validates every field', () => {
  const storage = memoryStorage({
    [WORKSPACE_PREFS_KEY]: JSON.stringify({
      density: 'compact',
      fontSize: 'giant',
      editorWidth: 'wide',
      defaultEditorMode: 'source',
      editorFontSize: 42,
      dashboardWidgets: ['activity', 'bogus', 'activity', 'publishing', 7],
      hiddenWidgets: ['health', 'bogus', 'health'],
      recentDocuments: ['a.md', 'a.md', '', 5, 'x'.repeat(401), 'keep.md', 'b.md'],
      recentCommands: [],
      sidebarCollapsed: 'yes',
    }),
  });
  const prefs = loadPreferences(storage);
  assert.equal(prefs.density, 'compact');
  assert.equal(prefs.fontSize, 'medium');
  assert.equal(prefs.editorWidth, 'wide');
  assert.equal(prefs.defaultEditorMode, 'source');
  assert.equal(prefs.editorFontSize, 'medium');
  assert.equal(prefs.sidebarCollapsed, false);
  assert.deepEqual(prefs.dashboardWidgets, [
    'activity',
    'publishing',
    'health',
    'recent-documents',
    'reviews',
    'drafts',
    'analytics',
    'assets',
    'projects',
  ]);
  assert.deepEqual(prefs.hiddenWidgets, ['health']);
  assert.deepEqual(prefs.recentDocuments, ['a.md', 'keep.md', 'b.md']);
  assert.deepEqual(prefs.recentCommands, []);
});

test('loadPreferences caps recent lists at 12 items and drops unsafe entries', () => {
  const many = Array.from({ length: 20 }, (_, index) => 'cmd-' + index);
  const storage = memoryStorage({
    [WORKSPACE_PREFS_KEY]: JSON.stringify({ recentCommands: many, recentDocuments: 'not-an-array', sidebarCollapsed: true }),
  });
  const prefs = loadPreferences(storage);
  assert.equal(prefs.recentCommands.length, MAX_RECENT_ITEMS);
  assert.deepEqual(prefs.recentCommands, many.slice(0, 12));
  assert.deepEqual(prefs.recentDocuments, []);
  assert.equal(prefs.sidebarCollapsed, true);
  assert.equal(MAX_RECENT_ITEMS, 12);
});

test('loadPreferences never throws on corrupt JSON, wrong shapes or failing storage', () => {
  for (const raw of ['{not json', 'null', '[]', '42', '"compact"', 'true', '']) {
    const prefs = loadPreferences(memoryStorage({ [WORKSPACE_PREFS_KEY]: raw }));
    assert.deepEqual(prefs, DEFAULT_WORKSPACE_PREFERENCES, raw);
  }
  const throwingGet: PreferencesStorage = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {},
    removeItem() {},
  };
  assert.deepEqual(loadPreferences(throwingGet), DEFAULT_WORKSPACE_PREFERENCES);

  // A stored partial with invalid values for each field falls back field by field.
  const garbage = loadPreferences(
    memoryStorage({
      [WORKSPACE_PREFS_KEY]: JSON.stringify({
        density: 'cozy',
        fontSize: null,
        editorWidth: 'huge',
        defaultEditorMode: 'wysiwyg',
        editorFontSize: 'tiny',
        dashboardWidgets: 'publishing',
        hiddenWidgets: { health: true },
        recentDocuments: null,
        recentCommands: [null, {}],
        sidebarCollapsed: 1,
      }),
    })
  );
  assert.deepEqual(garbage, DEFAULT_WORKSPACE_PREFERENCES);
});

test('savePreferences sanitizes input and returns false when storage rejects the write', () => {
  const storage = memoryStorage();
  const dirty = {
    ...DEFAULT_WORKSPACE_PREFERENCES,
    density: 'bogus' as WorkspacePreferences['density'],
    recentCommands: ['ok', '', 7 as unknown as string, 'ok'],
    dashboardWidgets: ['activity', 'nope'],
    hiddenWidgets: ['projects', 'nope'],
  };
  assert.equal(savePreferences(storage, dirty), true);
  const raw = storage.map.get(WORKSPACE_PREFS_KEY);
  assert.ok(raw);
  const stored = JSON.parse(raw) as WorkspacePreferences;
  assert.equal(stored.density, 'comfortable');
  assert.deepEqual(stored.dashboardWidgets, [
    'activity',
    'publishing',
    'health',
    'recent-documents',
    'reviews',
    'drafts',
    'analytics',
    'assets',
    'projects',
  ]);
  assert.deepEqual(stored.hiddenWidgets, ['projects']);
  assert.deepEqual(stored.recentCommands, ['ok']);
  assert.deepEqual(loadPreferences(storage), stored);

  const quotaStorage: PreferencesStorage = {
    getItem: () => null,
    setItem() {
      throw new Error('QuotaExceededError');
    },
    removeItem() {},
  };
  assert.equal(savePreferences(quotaStorage, DEFAULT_WORKSPACE_PREFERENCES), false);
});

test('updatePreferences merges partial patches, validates them and persists', () => {
  const storage = memoryStorage();
  let prefs = updatePreferences(storage, { density: 'compact', defaultEditorMode: 'preview', sidebarCollapsed: true });
  assert.equal(prefs.density, 'compact');
  assert.equal(prefs.defaultEditorMode, 'preview');
  assert.equal(prefs.sidebarCollapsed, true);
  assert.equal(prefs.fontSize, 'medium');

  prefs = updatePreferences(storage, {
    density: 'ultra' as WorkspacePreferences['density'],
    fontSize: 'large',
    recentDocuments: undefined,
  });
  assert.equal(prefs.density, 'compact', 'invalid patch value keeps the current value');
  assert.equal(prefs.fontSize, 'large');
  assert.equal(prefs.sidebarCollapsed, true);
  assert.deepEqual(loadPreferences(storage), prefs);

  // Storage failure still returns the merged preferences the UI should show.
  const quotaStorage: PreferencesStorage = {
    getItem: () => null,
    setItem() {
      throw new Error('QuotaExceededError');
    },
    removeItem() {},
  };
  const unsaved = updatePreferences(quotaStorage, { fontSize: 'small' });
  assert.equal(unsaved.fontSize, 'small');
});

test('resetPreferences clears storage and returns fresh defaults', () => {
  const storage = memoryStorage();
  savePreferences(storage, { ...DEFAULT_WORKSPACE_PREFERENCES, sidebarCollapsed: true });
  const first = resetPreferences(storage);
  assert.equal(storage.getItem(WORKSPACE_PREFS_KEY), null);
  assert.deepEqual(first, DEFAULT_WORKSPACE_PREFERENCES);
  first.hiddenWidgets.push('health');
  const second = resetPreferences(storage);
  assert.deepEqual(second.hiddenWidgets, []);
  assert.notEqual(first, second);
});

test('recordRecentDocument is pure, dedupes, trims and caps at 12', () => {
  const base = loadPreferences(memoryStorage());
  const one = recordRecentDocument(base, '  src/content/docs/a.md  ');
  assert.deepEqual(one.recentDocuments, ['src/content/docs/a.md']);
  assert.deepEqual(base.recentDocuments, [], 'input preferences are not mutated');
  const two = recordRecentDocument(one, 'src/content/docs/b.md');
  assert.deepEqual(two.recentDocuments, ['src/content/docs/b.md', 'src/content/docs/a.md']);
  const moved = recordRecentDocument(two, 'src/content/docs/a.md');
  assert.deepEqual(moved.recentDocuments, ['src/content/docs/a.md', 'src/content/docs/b.md']);
  assert.equal(recordRecentDocument(moved, '   '), moved);
  assert.equal(recordRecentDocument(moved, 'x'.repeat(401)), moved);

  let prefs = moved;
  for (let index = 0; index < 15; index += 1) prefs = recordRecentDocument(prefs, 'doc-' + index + '.md');
  assert.equal(prefs.recentDocuments.length, 12);
  assert.equal(prefs.recentDocuments[0], 'doc-14.md');
  assert.equal(prefs.recentDocuments[11], 'doc-3.md');
});

test('recordRecentCommand and recordCommandUse update recent commands with the same rules', () => {
  const base = loadPreferences(memoryStorage());
  let prefs = recordRecentCommand(base, 'view.toggle-outline');
  prefs = recordCommandUse(prefs, 'navigate.dashboard');
  assert.deepEqual(prefs.recentCommands, ['navigate.dashboard', 'view.toggle-outline']);
  prefs = recordRecentCommand(prefs, 'view.toggle-outline');
  assert.deepEqual(prefs.recentCommands, ['view.toggle-outline', 'navigate.dashboard']);
  assert.equal(recordRecentCommand(prefs, ''), prefs);
  assert.equal(recordRecentCommand(prefs, 'x'.repeat(121)), prefs);
  for (let index = 0; index < 20; index += 1) prefs = recordCommandUse(prefs, 'cmd.' + index);
  assert.equal(prefs.recentCommands.length, 12);
  assert.equal(prefs.recentCommands[0], 'cmd.19');
  assert.deepEqual(base.recentCommands, []);
});

/* ================================================================ widgets */

test('DASHBOARD_WIDGETS matches the default widget ids and default visibility', () => {
  assert.deepEqual(
    DASHBOARD_WIDGETS.map((widget) => widget.id),
    DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets
  );
  for (const widget of DASHBOARD_WIDGETS) {
    assert.ok(widget.label.length > 0);
    assert.ok(widget.description.length > 0);
    assert.equal(widget.defaultVisible, true);
  }
  const base = loadPreferences(memoryStorage());
  assert.deepEqual(visibleWidgetIds(base), DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);
  assert.deepEqual(
    visibleDashboardWidgets(base).map((widget) => widget.id),
    DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets
  );
});

test('visibleDashboardWidgets follows prefs order, ignores unknown ids and appends missing known ids', () => {
  const prefs: WorkspacePreferences = {
    ...DEFAULT_WORKSPACE_PREFERENCES,
    dashboardWidgets: ['activity', 'unknown-widget', 'projects', 'activity'],
    hiddenWidgets: ['projects'],
  };
  assert.deepEqual(visibleWidgetIds(prefs), [
    'activity',
    'publishing',
    'health',
    'recent-documents',
    'reviews',
    'drafts',
    'analytics',
    'assets',
  ]);
  const visible = visibleDashboardWidgets(prefs);
  assert.deepEqual(
    visible.map((widget) => widget.id),
    visibleWidgetIds(prefs)
  );
  const activity = visible.find((widget) => widget.id === 'activity');
  assert.equal(activity?.label, 'Activity');
  assert.equal(activity?.description, 'Recent edits, publishes and configuration changes.');
});

test('setWidgetVisible hides and restores widgets without losing their position', () => {
  const base = loadPreferences(memoryStorage());
  const hidden = setWidgetVisible(base, 'health', false);
  assert.deepEqual(hidden.hiddenWidgets, ['health']);
  assert.ok(!visibleWidgetIds(hidden).includes('health'));
  assert.equal(visibleWidgetIds(hidden).length, 8);

  const shown = setWidgetVisible(hidden, 'health', true);
  assert.deepEqual(shown.hiddenWidgets, []);
  assert.deepEqual(visibleWidgetIds(shown), DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);

  // Hiding twice is stable, and unknown ids are ignored.
  assert.deepEqual(setWidgetVisible(hidden, 'health', false).hiddenWidgets, ['health']);
  assert.equal(setWidgetVisible(hidden, 'not-a-widget', false), hidden);

  // Widgets missing from dashboardWidgets can still be shown later.
  const partial = { ...base, dashboardWidgets: ['activity'], hiddenWidgets: ['publishing'] };
  assert.ok(!visibleWidgetIds(partial).includes('publishing'));
  const restored = setWidgetVisible(partial, 'publishing', true);
  assert.ok(visibleWidgetIds(restored).includes('publishing'));
  assert.deepEqual(visibleWidgetIds(restored).slice(0, 2), ['activity', 'publishing']);
});

test('moveWidget reorders the full list within bounds and ignores unknown ids', () => {
  const base = loadPreferences(memoryStorage());
  const movedDown = moveWidget(base, 'publishing', 1);
  assert.deepEqual(movedDown.dashboardWidgets.slice(0, 3), ['health', 'publishing', 'recent-documents']);
  assert.deepEqual(base.dashboardWidgets, DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);

  const movedUp = moveWidget(movedDown, 'publishing', -5);
  assert.deepEqual(movedUp.dashboardWidgets.slice(0, 3), ['publishing', 'health', 'recent-documents']);

  const toEnd = moveWidget(base, 'projects', 99);
  assert.equal(toEnd.dashboardWidgets[toEnd.dashboardWidgets.length - 1], 'projects');

  const big = moveWidget(base, 'publishing', 3);
  assert.deepEqual(big.dashboardWidgets, [
    'health',
    'recent-documents',
    'reviews',
    'publishing',
    'drafts',
    'analytics',
    'assets',
    'activity',
    'projects',
  ]);

  assert.deepEqual(moveWidget(base, 'nope', 2).dashboardWidgets, DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);
  assert.deepEqual(moveWidget(base, 'publishing', 0).dashboardWidgets, DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);
  assert.deepEqual(moveWidget(base, 'publishing', Number.NaN).dashboardWidgets, DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);

  // Hidden widgets still occupy slots in the full list.
  const withHidden = setWidgetVisible(base, 'health', false);
  const movedHidden = moveWidget(withHidden, 'health', 2);
  assert.deepEqual(movedHidden.dashboardWidgets.slice(0, 4), ['publishing', 'recent-documents', 'reviews', 'health']);
  assert.deepEqual(movedHidden.hiddenWidgets, ['health']);
});

test('reorderDashboardWidgets reorders visible indices and keeps hidden widgets at the end', () => {
  const base = loadPreferences(memoryStorage());
  const withHidden = setWidgetVisible(base, 'health', false);
  // Visible order: publishing, recent-documents, reviews, drafts, analytics, assets, activity, projects.
  const reordered = reorderDashboardWidgets(withHidden, 0, 2);
  assert.deepEqual(reordered.dashboardWidgets, [
    'recent-documents',
    'reviews',
    'publishing',
    'drafts',
    'analytics',
    'assets',
    'activity',
    'projects',
    'health',
  ]);
  assert.deepEqual(visibleWidgetIds(reordered), [
    'recent-documents',
    'reviews',
    'publishing',
    'drafts',
    'analytics',
    'assets',
    'activity',
    'projects',
  ]);
  // Showing the hidden widget later appends it at the end of the visible order.
  const shown = setWidgetVisible(reordered, 'health', true);
  assert.deepEqual(visibleWidgetIds(shown).slice(-2), ['projects', 'health']);

  // Moving backwards works too.
  const backwards = reorderDashboardWidgets(base, 2, 0);
  assert.deepEqual(backwards.dashboardWidgets.slice(0, 4), ['recent-documents', 'publishing', 'health', 'reviews']);

  // Out-of-range, negative, non-integer and no-op moves leave preferences unchanged.
  assert.equal(reorderDashboardWidgets(base, -1, 0), base);
  assert.equal(reorderDashboardWidgets(base, 0, 9), base);
  assert.equal(reorderDashboardWidgets(base, 1.5, 0), base);
  assert.deepEqual(reorderDashboardWidgets(base, 3, 3).dashboardWidgets, DEFAULT_WORKSPACE_PREFERENCES.dashboardWidgets);
});

/* ============================================================== shortcuts */

test('SHORTCUTS covers the documented bindings and formats for Windows/Linux and macOS', () => {
  const byId = new Map(SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));
  assert.equal(byId.get('command-palette')?.keys, 'Mod+K');
  assert.equal(byId.get('command-palette')?.scope, 'studio');
  assert.equal(byId.get('global-search')?.keys, 'Mod+Shift+F');
  assert.equal(byId.get('save')?.keys, 'Mod+S');
  assert.equal(byId.get('new-document')?.keys, 'Mod+Alt+N');
  assert.equal(byId.get('history')?.keys, 'Mod+Alt+H');
  assert.equal(byId.get('outline')?.keys, 'Mod+Shift+O');
  assert.equal(byId.get('editor-mode-toggle')?.keys, 'Mod+Alt+M');
  assert.equal(byId.get('editor-mode-toggle')?.scope, 'editor');
  assert.equal(byId.get('shortcuts-help')?.keys, '?');
  for (const shortcut of SHORTCUTS) {
    assert.ok(shortcut.label.length > 0, shortcut.id);
    assert.ok(shortcut.description && shortcut.description.length > 0, shortcut.id);
  }

  assert.equal(formatShortcut(byId.get('command-palette') as ShortcutDef), 'Ctrl+K');
  assert.equal(formatShortcut(byId.get('command-palette') as ShortcutDef, true), '⌘K');
  assert.equal(formatShortcut(byId.get('global-search') as ShortcutDef), 'Ctrl+Shift+F');
  assert.equal(formatShortcut(byId.get('global-search') as ShortcutDef, true), '⇧⌘F');
  assert.equal(formatShortcut(byId.get('editor-mode-toggle') as ShortcutDef), 'Ctrl+Alt+M');
  assert.equal(formatShortcut(byId.get('editor-mode-toggle') as ShortcutDef, true), '⌥⌘M');
  assert.equal(formatShortcut(byId.get('shortcuts-help') as ShortcutDef), '?');
  assert.equal(formatShortcut(byId.get('shortcuts-help') as ShortcutDef, true), '?');
  assert.equal(formatShortcut('Mod+Alt+N'), 'Ctrl+Alt+N');
});

test('matchShortcut matches Mod bindings with Ctrl or Meta and requires exact modifiers', () => {
  assert.equal(matchShortcut({ key: 'k', ctrlKey: true })?.id, 'command-palette');
  assert.equal(matchShortcut({ key: 'K', metaKey: true })?.id, 'command-palette');
  assert.equal(matchShortcut({ key: 'f', ctrlKey: true, shiftKey: true })?.id, 'global-search');
  assert.equal(matchShortcut({ key: 'F', metaKey: true, shiftKey: true })?.id, 'global-search');
  assert.equal(matchShortcut({ key: 's', ctrlKey: true })?.id, 'save');
  assert.equal(matchShortcut({ key: 'n', ctrlKey: true, altKey: true })?.id, 'new-document');
  assert.equal(matchShortcut({ key: 'h', metaKey: true, altKey: true })?.id, 'history');
  assert.equal(matchShortcut({ key: 'o', ctrlKey: true, shiftKey: true })?.id, 'outline');
  assert.equal(matchShortcut({ key: 'm', ctrlKey: true, altKey: true })?.id, 'editor-mode-toggle');
  assert.equal(matchShortcut({ key: '?', shiftKey: true })?.id, 'shortcuts-help');
  assert.equal(matchShortcut({ key: '?' })?.id, 'shortcuts-help');

  // Extra or missing modifiers do not match.
  assert.equal(matchShortcut({ key: 'k', ctrlKey: true, shiftKey: true }), null);
  assert.equal(matchShortcut({ key: 'k', ctrlKey: true, altKey: true }), null);
  assert.equal(matchShortcut({ key: 'k' }), null);
  assert.equal(matchShortcut({ key: 'f', ctrlKey: true }), null);
  assert.equal(matchShortcut({ key: 's', ctrlKey: true, shiftKey: true }), null);
  assert.equal(matchShortcut({ key: 's', ctrlKey: true, altKey: true }), null);
  assert.equal(matchShortcut({ key: '?', ctrlKey: true, shiftKey: true }), null);
  assert.equal(matchShortcut({ key: 'x', ctrlKey: true }), null);
  assert.equal(matchShortcut({ key: '' }), null);
});

test('matchShortcut ignores IME composition events', () => {
  assert.equal(matchShortcut({ key: 'k', ctrlKey: true, isComposing: true }), null);
  assert.equal(matchShortcut({ key: 's', ctrlKey: true, keyCode: 229 }), null);
  assert.equal(matchShortcut({ key: '?', isComposing: true }), null);
  assert.equal(matchShortcut({ key: 'k', ctrlKey: true, isComposing: false, keyCode: 75 })?.id, 'command-palette');
});

test('matchShortcut suppresses studio shortcuts in editable targets but keeps global and editor ones', () => {
  // Command palette Mod+K is ignored inside inputs/editors so the editor link shortcut can win.
  for (const target of [
    { targetTag: 'input' },
    { targetTag: 'TEXTAREA' },
    { targetTag: 'select' },
    { targetTag: 'div', targetEditable: true },
    { targetTag: 'contenteditable' },
  ]) {
    assert.equal(matchShortcut({ key: 'k', ctrlKey: true, ...target }), null, JSON.stringify(target));
    assert.equal(matchShortcut({ key: 'f', ctrlKey: true, shiftKey: true, ...target }), null, JSON.stringify(target));
    assert.equal(matchShortcut({ key: 'n', ctrlKey: true, altKey: true, ...target }), null, JSON.stringify(target));
    assert.equal(matchShortcut({ key: 'h', ctrlKey: true, altKey: true, ...target }), null, JSON.stringify(target));
    assert.equal(matchShortcut({ key: 'o', ctrlKey: true, shiftKey: true, ...target }), null, JSON.stringify(target));
    assert.equal(matchShortcut({ key: '?', shiftKey: true, ...target }), null, JSON.stringify(target));
    // Save is global and the editor mode toggle belongs to the editor.
    assert.equal(matchShortcut({ key: 's', ctrlKey: true, ...target })?.id, 'save', JSON.stringify(target));
    assert.equal(matchShortcut({ key: 'm', ctrlKey: true, altKey: true, ...target })?.id, 'editor-mode-toggle');
  }

  // A non-editable target (or no target) still gets studio shortcuts.
  assert.equal(matchShortcut({ key: 'k', ctrlKey: true, targetTag: 'div' })?.id, 'command-palette');
  assert.equal(matchShortcut({ key: 'k', ctrlKey: true, targetTag: 'button', targetEditable: false })?.id, 'command-palette');

  // Custom registries work and default to global scope.
  const custom: ShortcutDef[] = [{ id: 'custom', label: 'Custom', keys: 'Mod+J' }];
  assert.equal(matchShortcut({ key: 'k', ctrlKey: true }, custom), null);
  assert.equal(matchShortcut({ key: 'j', metaKey: true, targetTag: 'input' }, custom)?.id, 'custom');
  assert.equal(matchShortcut({ key: 'j', ctrlKey: true }, []), null);
});

/* ========================================================= command palette */

function command(
  id: string,
  title: string,
  category: string,
  keywords: string[] = [],
  permission?: CmsPermission
): CommandItem {
  return { id, title, category, keywords, permission, run: () => {} };
}

const COMMANDS: CommandItem[] = [
  command('palette', 'Open command palette', 'Navigate', ['palette', 'commands']),
  command('settings', 'Open settings', 'Workspace', ['preferences', 'config']),
  command('new-page', 'New page', 'Document', ['create', 'document'], 'create'),
  command('publish', 'Publish site', 'Publishing', ['deploy', 'release'], 'publish'),
  command('health', 'Run health check', 'Quality', ['links', 'seo']),
  command('template', 'Save as template', 'Content', ['template'], 'manage_templates'),
  command('export', 'Export report', 'Reporting', ['csv']),
  command('zeta', 'Alpha tool', 'Zeta', ['alpha']),
  command('custom', 'Beta tool', 'Custom', ['beta']),
];

test('filterCommands with an empty query returns every permitted command in title order', () => {
  const all = filterCommands(COMMANDS, '');
  assert.deepEqual(
    all.map((item) => item.id),
    ['zeta', 'custom', 'export', 'new-page', 'palette', 'settings', 'publish', 'health', 'template']
  );
  assert.deepEqual(filterCommands(COMMANDS, '   ').map((item) => item.id), all.map((item) => item.id));
});

test('filterCommands gates commands through the permission callback', () => {
  const allow = (permission: CmsPermission | undefined): boolean =>
    permission !== 'publish' && permission !== 'manage_templates';
  const filtered = filterCommands(COMMANDS, '', allow);
  assert.equal(filtered.length, 7);
  assert.ok(!filtered.some((item) => item.id === 'publish' || item.id === 'template'));

  const seen: Array<CmsPermission | undefined> = [];
  const recorded = filterCommands(COMMANDS, '', (permission) => {
    seen.push(permission);
    return true;
  });
  assert.equal(recorded.length, COMMANDS.length);
  assert.equal(seen.length, COMMANDS.length);
  assert.ok(seen.includes(undefined), 'ungated commands pass undefined to the callback');
  assert.ok(seen.includes('publish'));
  assert.ok(seen.includes('create'));
});

test('filterCommands ranks title exact > prefix > word > substring > keyword > category', () => {
  const scoring: CommandItem[] = [
    command('exact', 'Sync', 'View'),
    command('prefix', 'Sync manager', 'View'),
    command('word', 'Cloud sync', 'View'),
    command('substring', 'Resync', 'View'),
    command('keyword', 'Keyword only', 'View', ['sync']),
    command('category', 'Category only', 'Sync'),
    command('nomatch', 'Unrelated', 'View', ['other']),
  ];
  assert.deepEqual(
    filterCommands(scoring, 'sync').map((item) => item.id),
    ['exact', 'prefix', 'word', 'substring', 'keyword', 'category']
  );
  // Keyword/category matches are case-insensitive.
  assert.deepEqual(
    filterCommands(scoring, 'SYNC').map((item) => item.id),
    ['exact', 'prefix', 'word', 'substring', 'keyword', 'category']
  );
  assert.deepEqual(filterCommands(scoring, 'zzz'), []);
});

test('filterCommands requires every token and breaks ties by title then id', () => {
  assert.deepEqual(filterCommands(COMMANDS, 'palette open').map((item) => item.id), ['palette']);
  assert.deepEqual(filterCommands(COMMANDS, 'open palette').map((item) => item.id), ['palette']);
  assert.deepEqual(filterCommands(COMMANDS, 'open zzz'), []);
  assert.deepEqual(filterCommands(COMMANDS, 'commands').map((item) => item.id), ['palette']);
  assert.deepEqual(filterCommands(COMMANDS, 'navigate').map((item) => item.id), ['palette']);
  assert.deepEqual(filterCommands(COMMANDS, 'open').map((item) => item.id), ['palette', 'settings']);

  const tie = [
    command('z', 'Open alpha', 'View'),
    command('a', 'Open alpha', 'View'),
    command('b', 'Open beta', 'View'),
  ];
  assert.deepEqual(filterCommands(tie, 'open').map((item) => item.id), ['a', 'z', 'b']);
});

test('groupCommands uses COMMAND_CATEGORIES order, appends unknown categories alphabetically and respects gates', () => {
  assert.deepEqual([...COMMAND_CATEGORIES], [
    'Navigate',
    'Workspace',
    'Document',
    'Publishing',
    'Quality',
    'Content',
    'Insights',
    'Automation',
    'View',
  ]);

  const groups = groupCommands(COMMANDS);
  assert.deepEqual(
    groups.map((group) => group.category),
    ['Navigate', 'Workspace', 'Document', 'Publishing', 'Quality', 'Content', 'Custom', 'Reporting', 'Zeta']
  );
  assert.deepEqual(groups[0].commands.map((item) => item.id), ['palette']);
  assert.deepEqual(groups[6].commands.map((item) => item.id), ['custom']);
  assert.deepEqual(groups[8].commands.map((item) => item.id), ['zeta']);

  const allow = (permission: CmsPermission | undefined): boolean => permission !== 'publish' && permission !== 'manage_templates';
  const permitted = groupCommands(COMMANDS, allow);
  assert.deepEqual(
    permitted.map((group) => group.category),
    ['Navigate', 'Workspace', 'Document', 'Quality', 'Custom', 'Reporting', 'Zeta']
  );
  const total = permitted.reduce((sum, group) => sum + group.commands.length, 0);
  assert.equal(total, 7);
  assert.equal(groups.reduce((sum, group) => sum + group.commands.length, 0), COMMANDS.length);

  // Grouping is stable: order inside a group follows the input (filtered list) order.
  const filtered = filterCommands(COMMANDS, 'o');
  const grouped = groupCommands(filtered);
  const flattened = grouped.flatMap((group) => group.commands.map((item) => item.id));
  assert.deepEqual(flattened.slice().sort(), filtered.map((item) => item.id).sort());
});

test('moveSelection and clampSelection handle wrapping, empty lists and bad input', () => {
  assert.equal(moveSelection(0, 1, 0), -1);
  assert.equal(moveSelection(0, 1, -3), -1);
  assert.equal(moveSelection(0, 1, Number.NaN), -1);
  assert.equal(moveSelection(-1, 1, 4), 0);
  assert.equal(moveSelection(-1, -1, 4), 3);
  assert.equal(moveSelection(-1, 0, 4), 0);
  assert.equal(moveSelection(3, 1, 4), 0);
  assert.equal(moveSelection(0, -1, 4), 3);
  assert.equal(moveSelection(1, 2, 4), 3);
  assert.equal(moveSelection(1, -2, 4), 3);
  assert.equal(moveSelection(2, 0, 4), 2);
  assert.equal(moveSelection(10, 1, 4), 0);
  assert.equal(moveSelection(1, Number.NaN, 4), 1);

  assert.equal(clampSelection(-5, 4), 0);
  assert.equal(clampSelection(9, 4), 3);
  assert.equal(clampSelection(1.9, 4), 1);
  assert.equal(clampSelection(0, 0), -1);
  assert.equal(clampSelection(0, -2), -1);
  assert.equal(clampSelection(Number.NaN, 4), 0);
  assert.equal(clampSelection(Number.POSITIVE_INFINITY, 4), 0);
});

test('workspaceCssVars maps preferences to CSS custom properties', () => {
  const base = loadPreferences(memoryStorage());
  assert.deepEqual(workspaceCssVars(base), {
    '--ad-density': '1',
    '--ad-font-size': '14px',
    '--ad-editor-width': '100%',
  });
  assert.deepEqual(
    workspaceCssVars({ ...base, density: 'compact', fontSize: 'small', editorWidth: 'narrow' }),
    { '--ad-density': '0.8', '--ad-font-size': '13px', '--ad-editor-width': '48rem' }
  );
  assert.deepEqual(workspaceCssVars({ ...base, density: 'comfortable', fontSize: 'large', editorWidth: 'wide' }), {
    '--ad-density': '1',
    '--ad-font-size': '16px',
    '--ad-editor-width': '100%',
  });
});

/* ============================================================ search index */

const PATHS = {
  ray: 'src/content/docs/voxelworld/guides/ray-casting.md',
  world: 'src/content/docs/voxelworld/api/world.md',
  overview: 'src/content/docs/terrain/overview.md',
  guidesIndex: 'src/content/docs/voxelworld/guides/index.md',
  standalone: 'docs/notes/standalone.md',
  extra: 'src/content/docs/voxelworld/guides-extra/notes.md',
} as const;

const RAY_TEXT = [
  '---',
  'title: Ray casting basics',
  'description: Cast voxel rays efficiently',
  'legacy-slug: raycast-engine',
  '---',
  '',
  '# Ray casting basics',
  '',
  '## Chunk streaming',
  '',
  'Voxel traversal walks the grid cell by cell and reports the first solid block hit.',
  '',
  '```ts',
  'const hit = chunkBuilder.trace(origin, direction);',
  '```',
  '',
  'Repeated filler words keep the snippet window realistic. '.repeat(4),
  'The final paragraph mentions zebrafinch uniquely.',
].join('\n');

const TEMPLATE: CmsTemplate = {
  id: 'tpl-guide',
  name: 'Guide template',
  description: 'Starter layout for how-to pages',
  category: 'guides',
  frontmatter: { sidebar: { order: 3 }, customField: 'tplfrontmattertoken' },
  body: '## Steps\n\nWrite template steps here.',
  builtin: false,
  updatedAt: '2026-12-12T09:00:00Z',
};

const SNIPPET: CmsSnippet = {
  id: 'snip-callout',
  name: 'Warning callout',
  description: 'Styled warning box',
  category: 'markdown',
  language: 'mdx',
  content: '<Aside type="caution">Snippet body whalefinch</Aside>',
  tags: ['callout', 'admonition'],
  updatedAt: '2026-12-11T09:00:00Z',
};

const BLOCK: ReusableBlock = {
  id: 'blk-prereqs',
  name: 'Prerequisites block',
  description: 'Shared prerequisites list',
  content: 'You need Node 24 and pnpm. blocktoken quokka',
  updatedAt: '2026-12-09T09:00:00Z',
  updatedBy: 'ada',
};

const OPEN_COMMENT: DocumentComment = {
  id: 'cmt-1',
  path: PATHS.ray,
  heading: 'Chunk streaming',
  section: 'chunk-streaming',
  body: 'Should we mention greedy meshing here? commenttoken',
  author: 'grace',
  createdAt: '2026-12-13T09:00:00Z',
  resolved: false,
  replies: [
    { id: 'rep-1', author: 'ada', body: 'Good idea, replytoken added to backlog.', createdAt: '2026-12-14T09:00:00Z' },
  ],
};

const RESOLVED_COMMENT: DocumentComment = {
  id: 'cmt-2',
  path: PATHS.world,
  body: 'Typo fixed.',
  author: 'linus',
  createdAt: '2026-12-01T09:00:00Z',
  resolved: true,
  resolvedBy: 'grace',
  resolvedAt: '2026-12-02T09:00:00Z',
  replies: [],
};

const REVIEW: ReviewRequest = {
  id: 'rev-1',
  path: PATHS.ray,
  title: 'Ray guide review',
  summary: 'Adds greedy meshing section reviewtoken',
  author: 'ada',
  status: 'open',
  createdAt: '2026-12-15T11:00:00Z',
  updatedAt: '2026-12-16T08:00:00Z',
  reviewers: ['grace'],
  decisions: [
    { reviewer: 'grace', decision: 'changes_requested', note: 'Please mention decisiontoken', at: '2026-12-16T08:00:00Z' },
  ],
};

const ACTIVITY: ActivityEvent = {
  id: 'act-1',
  type: 'document.edited',
  actor: 'ada',
  at: '2026-12-17T12:00:00Z',
  summary: 'Edited Ray casting basics',
  targetPath: PATHS.ray,
  commitSha: 'abc1234',
  metadata: { revision: 7, note: 'activitytoken' },
};

const REDIRECT_ENABLED: RedirectRule = {
  id: 'red-1',
  source: '/old/raycast/',
  destination: '/voxelworld/guides/ray-casting/',
  status: 301,
  enabled: true,
  note: 'Moved during restructure redirecttoken',
  createdAt: '2026-11-20T00:00:00Z',
  updatedAt: '2026-12-05T00:00:00Z',
};

const REDIRECT_DISABLED: RedirectRule = {
  id: 'red-2',
  source: '/old/terrain/',
  destination: '/terrain/overview/',
  status: 302,
  enabled: false,
  createdAt: '2026-12-06T00:00:00Z',
};

const INDEX_INPUT = {
  pages: [
    { path: PATHS.ray, text: RAY_TEXT, updatedAt: '2026-12-15T10:00:00Z' },
    {
      path: PATHS.world,
      title: 'World API',
      text: '---\ntitle: World API Ignored\n---\n\n# World API\n\nQuery voxel blocks by coordinate.\n',
      updatedAt: '2026-12-14T09:00:00Z',
    },
    { path: PATHS.overview, text: '# Terrain overview\n\nHeightmaps and biomes.\n', updatedAt: '2026-12-10T08:30:00Z' },
    {
      path: PATHS.guidesIndex,
      text: '---\ndescription: Guide index\n---\n\nAll voxelworld guides live here.\n',
      updatedAt: '2026-12-12T00:00:00Z',
    },
    {
      path: PATHS.standalone,
      title: 'Standalone note',
      text: 'No content root here.',
      project: 'external',
      updatedAt: '2026-11-01T00:00:00Z',
    },
    { path: PATHS.extra, title: 'Extra notes', text: 'Neighbouring folder about voxel biomes.' },
  ],
  assets: [
    { path: 'public/images/voxel-grid.png', name: 'Voxel grid texture', sha: 'sha256gridasset', updatedAt: '2026-12-08T00:00:00Z' },
    { path: 'public/images/terrain-heightmap.jpg' },
  ],
  templates: [TEMPLATE],
  snippets: [SNIPPET],
  blocks: [BLOCK],
  comments: [OPEN_COMMENT, RESOLVED_COMMENT],
  reviews: [REVIEW],
  activity: [ACTIVITY],
  redirects: [REDIRECT_ENABLED, REDIRECT_DISABLED],
  healthByPath: {
    [PATHS.ray]: { errors: 0, warnings: 0 },
    [PATHS.world]: { errors: 2 },
    [PATHS.guidesIndex]: { warnings: 1 },
  },
} satisfies Parameters<typeof buildSearchIndex>[0];

const INDEX = buildSearchIndex(INDEX_INPUT);

const PAGE_IDS = {
  ray: 'page:' + PATHS.ray,
  world: 'page:' + PATHS.world,
  overview: 'page:' + PATHS.overview,
  guidesIndex: 'page:' + PATHS.guidesIndex,
  standalone: 'page:' + PATHS.standalone,
  extra: 'page:' + PATHS.extra,
} as const;

function indexDoc(id: string): SearchDoc {
  const found = INDEX.find((doc) => doc.id === id);
  assert.ok(found, 'missing index doc ' + id);
  return found;
}

test('buildSearchIndex indexes every content kind with clean optional fields', () => {
  assert.equal(INDEX.length, 17);
  assert.deepEqual(
    [...new Set(INDEX.map((doc) => doc.kind))].sort(),
    ['activity', 'asset', 'block', 'comment', 'page', 'redirect', 'review', 'snippet', 'template']
  );
  assert.equal(new Set(INDEX.map((doc) => doc.id)).size, INDEX.length);
  for (const doc of INDEX) {
    assert.ok(doc.id && doc.title, doc.id);
    assert.equal(typeof doc.subtitle, 'string');
    assert.equal(typeof doc.text, 'string');
    for (const value of Object.values(doc)) assert.notEqual(value, undefined, doc.id + ' has an undefined field');
  }

  const ray = indexDoc(PAGE_IDS.ray);
  assert.equal(ray.title, 'Ray casting basics');
  assert.equal(ray.subtitle, 'Cast voxel rays efficiently');
  assert.equal(ray.project, 'voxelworld');
  assert.equal(ray.category, 'voxelworld');
  assert.equal(ray.health, 'healthy');
  assert.equal(ray.updatedAt, '2026-12-15T10:00:00Z');
  assert.equal(ray.text, RAY_TEXT);

  // Explicit title wins over frontmatter; project derives from the content path.
  const world = indexDoc(PAGE_IDS.world);
  assert.equal(world.title, 'World API');
  assert.equal(world.project, 'voxelworld');
  assert.equal(world.health, 'issues');

  // No title or frontmatter: falls back to the file name (or parent for index.md).
  const overview = indexDoc(PAGE_IDS.overview);
  assert.equal(overview.title, 'Overview');
  assert.equal(overview.subtitle, 'terrain/overview');
  assert.equal(overview.project, 'terrain');
  assert.ok(!('health' in overview));
  const guidesIndex = indexDoc(PAGE_IDS.guidesIndex);
  assert.equal(guidesIndex.title, 'Guides');
  assert.equal(guidesIndex.subtitle, 'Guide index');
  assert.equal(guidesIndex.project, 'voxelworld');
  assert.equal(guidesIndex.health, 'issues');

  // Explicit project overrides path derivation; a path outside content/docs has no project.
  const standalone = indexDoc(PAGE_IDS.standalone);
  assert.equal(standalone.project, 'external');
  assert.equal(standalone.title, 'Standalone note');
  const extra = indexDoc(PAGE_IDS.extra);
  assert.equal(extra.project, 'voxelworld');
  assert.ok(!('updatedAt' in extra));
});

test('buildSearchIndex maps records from every CMS collection', () => {
  const asset = indexDoc('asset:public/images/voxel-grid.png');
  assert.equal(asset.kind, 'asset');
  assert.equal(asset.title, 'Voxel grid texture');
  assert.equal(asset.subtitle, 'public/images/voxel-grid.png');
  assert.equal(asset.path, 'public/images/voxel-grid.png');
  assert.equal(asset.updatedAt, '2026-12-08T00:00:00Z');
  assert.ok(asset.text.includes('sha256gridasset'));
  const unnamedAsset = indexDoc('asset:public/images/terrain-heightmap.jpg');
  assert.equal(unnamedAsset.title, 'terrain-heightmap.jpg');
  assert.equal(unnamedAsset.subtitle, 'public/images/terrain-heightmap.jpg');

  const template = indexDoc('template:tpl-guide');
  assert.equal(template.title, 'Guide template');
  assert.equal(template.subtitle, 'Starter layout for how-to pages');
  assert.equal(template.category, 'guides');
  assert.equal(template.updatedAt, TEMPLATE.updatedAt);
  assert.ok(template.text.includes('tplfrontmattertoken'));
  assert.ok(template.text.includes('Write template steps here.'));
  assert.ok(template.text.includes('"order":3'));

  const snippet = indexDoc('snippet:snip-callout');
  assert.equal(snippet.title, 'Warning callout');
  assert.equal(snippet.subtitle, 'Styled warning box');
  assert.equal(snippet.category, 'markdown');
  assert.equal(snippet.updatedAt, SNIPPET.updatedAt);
  for (const piece of ['whalefinch', '<Aside type="caution">', 'admonition', 'mdx']) {
    assert.ok(snippet.text.includes(piece), piece);
  }

  const block = indexDoc('block:blk-prereqs');
  assert.equal(block.title, 'Prerequisites block');
  assert.equal(block.subtitle, 'Shared prerequisites list');
  assert.equal(block.updatedAt, BLOCK.updatedAt);
  for (const piece of ['quokka', 'Node 24', 'ada']) assert.ok(block.text.includes(piece), piece);

  const comment = indexDoc('comment:cmt-1');
  assert.equal(comment.title, 'Comment on Chunk streaming');
  assert.equal(comment.subtitle, 'grace · ' + PATHS.ray);
  assert.equal(comment.path, PATHS.ray);
  assert.equal(comment.status, 'open');
  assert.equal(comment.updatedAt, '2026-12-14T09:00:00Z', 'latest reply timestamp wins');
  for (const piece of ['commenttoken', 'replytoken', 'Chunk streaming', 'greedy meshing']) {
    assert.ok(comment.text.includes(piece), piece);
  }
  const resolved = indexDoc('comment:cmt-2');
  assert.equal(resolved.title, 'Comment on world.md');
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.updatedAt, '2026-12-02T09:00:00Z');

  const review = indexDoc('review:rev-1');
  assert.equal(review.title, 'Ray guide review');
  assert.equal(review.subtitle, 'ada · ' + PATHS.ray);
  assert.equal(review.status, 'open');
  assert.equal(review.updatedAt, '2026-12-16T08:00:00Z');
  for (const piece of ['reviewtoken', 'decisiontoken', 'changes_requested', 'grace']) {
    assert.ok(review.text.includes(piece), piece);
  }

  const activity = indexDoc('activity:act-1');
  assert.equal(activity.title, 'Edited Ray casting basics');
  assert.equal(activity.subtitle, 'ada · document.edited');
  assert.equal(activity.path, PATHS.ray);
  assert.equal(activity.updatedAt, '2026-12-17T12:00:00Z');
  for (const piece of ['activitytoken', 'revision: 7', 'abc1234', 'document.edited']) {
    assert.ok(activity.text.includes(piece), piece);
  }

  const redirect = indexDoc('redirect:red-1');
  assert.equal(redirect.title, '/old/raycast/ → /voxelworld/guides/ray-casting/');
  assert.equal(redirect.subtitle, 'Moved during restructure redirecttoken');
  assert.equal(redirect.path, '/old/raycast/');
  assert.equal(redirect.status, 'enabled');
  assert.equal(redirect.updatedAt, '2026-12-05T00:00:00Z');
  const disabled = indexDoc('redirect:red-2');
  assert.equal(disabled.subtitle, '302 redirect');
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.updatedAt, '2026-12-06T00:00:00Z');
});

test('buildSearchIndex tolerates empty input and a missing health map', () => {
  assert.deepEqual(buildSearchIndex({ pages: [] }), []);
  const built = buildSearchIndex({ pages: [{ path: 'notes/foo-bar.md', text: 'Body only' }] });
  assert.equal(built.length, 1);
  assert.equal(built[0].title, 'Foo bar');
  assert.equal(built[0].subtitle, 'notes/foo-bar');
  assert.equal(built[0].project, undefined);
  assert.ok(!('health' in built[0]));
  assert.ok(!('project' in built[0]));
});

/* ============================================================ search query */

function makeDoc(partial: Partial<SearchDoc> & Pick<SearchDoc, 'id' | 'kind' | 'title'>): SearchDoc {
  return { subtitle: '', text: '', ...partial };
}

function queryIndex(query: string, filters: SearchFilters = {}) {
  return searchDocuments(INDEX, query, filters);
}

test('tokenizeQuery handles words, phrases, duplicates and unclosed quotes', () => {
  assert.deepEqual(tokenizeQuery('  Ray   CASTING '), ['ray', 'casting']);
  assert.deepEqual(tokenizeQuery('"Ray Casting" world'), ['ray casting', 'world']);
  assert.deepEqual(tokenizeQuery('"  spaced   phrase  " word'), ['spaced phrase', 'word']);
  assert.deepEqual(tokenizeQuery('ray ray RAY'), ['ray']);
  assert.deepEqual(tokenizeQuery('"unclosed phrase'), ['unclosed', 'phrase']);
  assert.deepEqual(tokenizeQuery('"hello world" "hello world" second'), ['hello world', 'second']);
  assert.deepEqual(tokenizeQuery('voxel-grid'), ['voxel-grid']);
  assert.deepEqual(tokenizeQuery(''), []);
  assert.deepEqual(tokenizeQuery('   '), []);
  assert.deepEqual(tokenizeQuery('""'), []);
});

test('search covers page titles, headings, body, code blocks and frontmatter', () => {
  const code = queryIndex('chunkBuilder', { kinds: ['page'] });
  assert.equal(code.total, 1);
  assert.equal(code.results[0].doc.id, PAGE_IDS.ray);
  assert.ok(code.results[0].score > 0);
  assert.ok(code.results[0].matches >= 1);
  assert.equal(code.results[0].doc, indexDoc(PAGE_IDS.ray), 'result keeps the indexed doc object');

  const heading = queryIndex('"chunk streaming"', { kinds: ['page'] });
  assert.equal(heading.total, 1);
  assert.equal(heading.results[0].doc.id, PAGE_IDS.ray);

  for (const fragment of ['legacy-slug', 'raycast-engine', '"cast voxel rays efficiently"']) {
    const result = queryIndex(fragment, { kinds: ['page'] });
    assert.equal(result.total, 1, fragment);
    assert.equal(result.results[0].doc.id, PAGE_IDS.ray, fragment);
  }

  // Title terms are case-insensitive.
  assert.equal(queryIndex('RAY CASTING', { kinds: ['page'] }).results[0].doc.id, PAGE_IDS.ray);
});

test('search reaches records from every collection', () => {
  const cases: Array<[string, SearchDoc['kind'], string]> = [
    ['zebrafinch', 'page', PAGE_IDS.ray],
    ['sha256gridasset', 'asset', 'asset:public/images/voxel-grid.png'],
    ['voxel-grid', 'asset', 'asset:public/images/voxel-grid.png'],
    ['terrain-heightmap', 'asset', 'asset:public/images/terrain-heightmap.jpg'],
    ['tplfrontmattertoken', 'template', 'template:tpl-guide'],
    ['whalefinch', 'snippet', 'snippet:snip-callout'],
    ['admonition', 'snippet', 'snippet:snip-callout'],
    ['quokka', 'block', 'block:blk-prereqs'],
    ['replytoken', 'comment', 'comment:cmt-1'],
    ['decisiontoken', 'review', 'review:rev-1'],
    ['activitytoken', 'activity', 'activity:act-1'],
    ['redirecttoken', 'redirect', 'redirect:red-1'],
  ];
  for (const [term, kind, id] of cases) {
    const result = queryIndex(term, { kinds: [kind] });
    assert.equal(result.total, 1, term);
    assert.equal(result.results[0].doc.id, id, term);
    assert.ok(result.results[0].score > 0, term);
  }
  // Repeated calls are deterministic.
  assert.deepEqual(queryIndex('voxel'), queryIndex('voxel'));
});

test('searchDocuments ranks title hits above path, category and body hits', () => {
  const docs: SearchDoc[] = [
    makeDoc({ id: 'body', kind: 'page', title: 'Neutral one', text: 'Mentioning spotlight deep inside the body only.' }),
    makeDoc({ id: 'path', kind: 'page', title: 'Path doc', path: 'docs/spotlight/index.md', text: 'nothing' }),
    makeDoc({ id: 'category', kind: 'page', title: 'Category doc', category: 'spotlight', text: 'nothing' }),
    makeDoc({ id: 'substring', kind: 'page', title: 'Autospotlight', text: 'nothing' }),
    makeDoc({ id: 'word', kind: 'page', title: 'Using spotlight now', text: 'nothing' }),
    makeDoc({ id: 'prefix', kind: 'page', title: 'Spotlight guide', text: 'nothing' }),
    makeDoc({ id: 'exact', kind: 'page', title: 'Spotlight', text: 'nothing' }),
  ];
  const ranked = searchDocuments(docs, 'spotlight');
  assert.deepEqual(
    ranked.results.map((result) => result.doc.id),
    ['exact', 'prefix', 'word', 'substring', 'category', 'path', 'body']
  );
  assert.equal(ranked.total, 7);
  for (let index = 0; index < ranked.results.length - 1; index += 1) {
    assert.ok(ranked.results[index].score > ranked.results[index + 1].score, 'scores strictly decrease');
  }
});

test('searchDocuments breaks score ties by updatedAt descending, then title', () => {
  const docs: SearchDoc[] = [
    makeDoc({ id: 'old', kind: 'page', title: 'Alpha', text: 'needle', updatedAt: '2026-01-01T00:00:00Z' }),
    makeDoc({ id: 'new', kind: 'page', title: 'Zulu', text: 'needle', updatedAt: '2026-02-01T00:00:00Z' }),
    makeDoc({ id: 'newer-b', kind: 'page', title: 'Bravo', text: 'needle', updatedAt: '2026-03-01T00:00:00Z' }),
    makeDoc({ id: 'newer-a', kind: 'page', title: 'Alpha', text: 'needle', updatedAt: '2026-03-01T00:00:00Z' }),
    makeDoc({ id: 'undated', kind: 'page', title: 'Aardvark', text: 'needle' }),
  ];
  assert.deepEqual(
    searchDocuments(docs, 'needle').results.map((result) => result.doc.id),
    ['newer-a', 'newer-b', 'new', 'old', 'undated']
  );
});

test('quoted phrases match contiguous text; unquoted queries are AND across words', () => {
  const docs: SearchDoc[] = [
    makeDoc({ id: 'contiguous', kind: 'page', title: 'Alpha', text: 'Learn ray casting with voxels.' }),
    makeDoc({ id: 'split', kind: 'page', title: 'Beta', text: 'A ray of light hits the casting shadow.' }),
    makeDoc({ id: 'plural', kind: 'page', title: 'Gamma', text: 'Casting rays is fun.' }),
    makeDoc({ id: 'title', kind: 'page', title: 'Ray casting reference', text: 'Unrelated words.' }),
  ];
  const quoted = searchDocuments(docs, '"ray casting"');
  assert.equal(quoted.total, 2);
  assert.deepEqual(quoted.results.map((result) => result.doc.id).sort(), ['contiguous', 'title']);
  assert.ok(!quoted.results.some((result) => result.doc.id === 'split'));

  const loose = searchDocuments(docs, 'ray casting');
  assert.equal(loose.total, 4);
  assert.deepEqual(searchDocuments(docs, 'ray voxels').results.map((result) => result.doc.id), ['contiguous']);
  assert.equal(searchDocuments(docs, 'ray voxels phantom').total, 0);
  assert.equal(queryIndex('voxel zebrafinch', { kinds: ['page'] }).total, 1);
  assert.equal(queryIndex('zebrafinch quokka').total, 0);
});

test('matches counts occurrences across title and body', () => {
  const doc = makeDoc({
    id: 'counts',
    kind: 'page',
    title: 'Echo',
    subtitle: 'Echo chamber',
    text: 'echo echo echo in body, echo again.',
  });
  const result = searchDocuments([doc], 'echo');
  assert.equal(result.total, 1);
  // 1 in title + 1 in subtitle + 4 in body.
  assert.equal(result.results[0].matches, 6);
  assert.ok(result.results[0].score > 0);
});

test('search results include a bounded plain-text snippet around the match', () => {
  const hit = queryIndex('zebrafinch', { kinds: ['page'] });
  assert.equal(hit.total, 1);
  const result = hit.results[0];
  assert.equal(result.doc.id, PAGE_IDS.ray);
  assert.ok(result.snippet.length <= 160, 'snippet length ' + result.snippet.length);
  assert.ok(result.snippet.startsWith('…'));
  assert.ok(result.snippet.includes('zebrafinch'));
  assert.ok(!result.snippet.includes('```'));
  assert.ok(!/<[a-z]/i.test(result.snippet));
});

test('search filters by kinds, project and folder prefix', () => {
  assert.equal(queryIndex('voxel', { kinds: ['page'] }).total, 4);
  assert.equal(queryIndex('voxel', { kinds: ['asset'] }).total, 1);
  assert.equal(queryIndex('voxel', { kinds: ['asset'] }).results[0].doc.id, 'asset:public/images/voxel-grid.png');
  assert.equal(queryIndex('voxel', { kinds: [] }).total, queryIndex('voxel').total, 'empty kinds array means no filter');

  assert.equal(queryIndex('voxel', { project: 'voxelworld' }).total, 4);
  assert.equal(queryIndex('', { project: 'voxelworld' }).total, 4);
  assert.equal(queryIndex('', { project: 'terrain' }).total, 1);
  assert.equal(queryIndex('', { project: 'terrain' }).results[0].doc.id, PAGE_IDS.overview);
  assert.equal(queryIndex('', { project: 'voxel' }).total, 0, 'project filter is exact');
  assert.equal(queryIndex('', { project: 'external' }).results[0].doc.id, PAGE_IDS.standalone);

  const guides = queryIndex('', { folder: 'src/content/docs/voxelworld/guides', kinds: ['page'] });
  assert.deepEqual(guides.results.map((result) => result.doc.id).sort(), [PAGE_IDS.guidesIndex, PAGE_IDS.ray].sort());
  assert.equal(queryIndex('', { folder: 'src/content/docs/voxelworld/guides/', kinds: ['page'] }).total, 2);
  assert.equal(
    queryIndex('', { folder: 'src/content/docs/voxelworld/guides', kinds: ['page'] }).results.some(
      (result) => result.doc.id === PAGE_IDS.extra
    ),
    false,
    'sibling folder guides-extra must not match guides'
  );
  assert.equal(queryIndex('', { folder: 'src/content/docs/voxelworld', kinds: ['page'] }).total, 4);
  assert.equal(queryIndex('', { folder: 'src/content/docs/voxelworld/guides', kinds: ['asset'] }).total, 0);
  assert.equal(queryIndex('', { folder: 'public' }).total, 2);
  assert.equal(queryIndex('', { folder: PATHS.ray, kinds: ['page'] }).results[0].doc.id, PAGE_IDS.ray);
  assert.equal(queryIndex('voxel', { project: 'voxelworld', folder: 'src/content/docs/voxelworld/guides', kinds: ['page'] }).total, 2);
});

test('search filters by status, date range and health', () => {
  assert.equal(queryIndex('', { status: 'open' }).total, 2);
  const openComments = queryIndex('', { status: 'open', kinds: ['comment'] });
  assert.equal(openComments.total, 1);
  assert.equal(openComments.results[0].doc.id, 'comment:cmt-1');
  assert.equal(queryIndex('', { status: 'resolved' }).total, 1);
  assert.equal(queryIndex('', { status: 'resolved' }).results[0].doc.id, 'comment:cmt-2');
  assert.equal(queryIndex('', { status: 'enabled' }).results[0].doc.id, 'redirect:red-1');
  assert.equal(queryIndex('', { status: 'disabled' }).results[0].doc.id, 'redirect:red-2');
  assert.equal(queryIndex('', { status: 'unknown-status' }).total, 0);

  // Pages updated on/after 2026-12-12: ray (15th), world (14th), guidesIndex (12th 00:00).
  const recentPages = queryIndex('', { kinds: ['page'], dateFrom: '2026-12-12' });
  assert.equal(recentPages.total, 3);
  assert.deepEqual(recentPages.results.map((result) => result.doc.id), [PAGE_IDS.ray, PAGE_IDS.world, PAGE_IDS.guidesIndex]);
  // Inclusive window 10..12 for pages: overview (10th) and guidesIndex (12th).
  const windowPages = queryIndex('', { kinds: ['page'], dateFrom: '2026-12-10', dateTo: '2026-12-12' });
  assert.equal(windowPages.total, 2);
  assert.deepEqual(windowPages.results.map((result) => result.doc.id).sort(), [PAGE_IDS.guidesIndex, PAGE_IDS.overview].sort());
  // A date-only upper bound covers the whole UTC day (template is 2026-12-12T09:00:00Z).
  const singleDay = queryIndex('', { dateFrom: '2026-12-12', dateTo: '2026-12-12' });
  assert.equal(singleDay.total, 2);
  assert.deepEqual(singleDay.results.map((result) => result.doc.id).sort(), ['page:' + PATHS.guidesIndex, 'template:tpl-guide'].sort());
  // Docs without updatedAt (and pages outside the range) are excluded; invalid bounds are ignored.
  assert.equal(queryIndex('', { kinds: ['page'], dateFrom: '2026-12-01', dateTo: '2026-12-31' }).total, 4);
  assert.equal(queryIndex('', { kinds: ['page'], dateFrom: 'not-a-date' }).total, 6);
  assert.equal(queryIndex('', { kinds: ['page'], dateTo: 'garbage' }).total, 6);
  assert.equal(queryIndex('', { dateFrom: '2026-12-31', dateTo: '2026-12-01' }).total, 0);

  const healthy = queryIndex('', { health: 'healthy' });
  assert.equal(healthy.total, 1);
  assert.equal(healthy.results[0].doc.id, PAGE_IDS.ray);
  const issues = queryIndex('', { health: 'issues' });
  assert.equal(issues.total, 2);
  assert.deepEqual(issues.results.map((result) => result.doc.id), [PAGE_IDS.world, PAGE_IDS.guidesIndex]);
  assert.equal(queryIndex('voxel', { health: 'issues' }).total, 2);
  assert.equal(queryIndex('zebrafinch', { health: 'issues' }).total, 0);
  assert.equal(queryIndex('zebrafinch', { health: 'healthy' }).total, 1);

  // Combined filters intersect.
  const combined = queryIndex('voxel', {
    kinds: ['page'],
    project: 'voxelworld',
    folder: 'src/content/docs/voxelworld/guides',
    dateFrom: '2026-12-01',
    dateTo: '2026-12-31',
  });
  assert.equal(combined.total, 2);
  assert.deepEqual(combined.results.map((result) => result.doc.id), [PAGE_IDS.ray, PAGE_IDS.guidesIndex]);
});

test('empty query browses matching docs by updatedAt descending with score 0', () => {
  const browse = searchDocuments(INDEX, '');
  const expectedIds = [
    'activity:act-1',
    'review:rev-1',
    PAGE_IDS.ray,
    'comment:cmt-1',
    PAGE_IDS.world,
    'template:tpl-guide',
    PAGE_IDS.guidesIndex,
    'snippet:snip-callout',
    PAGE_IDS.overview,
    'block:blk-prereqs',
    'asset:public/images/voxel-grid.png',
    'redirect:red-2',
    'redirect:red-1',
    'comment:cmt-2',
    PAGE_IDS.standalone,
    PAGE_IDS.extra,
    'asset:public/images/terrain-heightmap.jpg',
  ];
  assert.equal(browse.total, 17);
  assert.deepEqual(browse.results.map((result) => result.doc.id), expectedIds);
  assert.ok(browse.results.every((result) => result.score === 0 && result.matches === 0));
  assert.ok(browse.results[0].snippet.startsWith('Edited Ray casting basics'));
  assert.ok(browse.results[0].snippet.length <= 160);

  // Whitespace and empty quotes behave like an empty query.
  assert.deepEqual(searchDocuments(INDEX, '   '), browse);
  assert.deepEqual(searchDocuments(INDEX, '""'), browse);

  // Dated docs come first in non-increasing order; undated docs come last.
  let seenUndated = false;
  let previous = Number.POSITIVE_INFINITY;
  for (const result of browse.results) {
    if (result.doc.updatedAt) {
      assert.equal(seenUndated, false, 'dated docs must precede undated docs');
      const time = Date.parse(result.doc.updatedAt);
      assert.ok(time <= previous, result.doc.id + ' should not be newer than the previous result');
      previous = time;
    } else {
      seenUndated = true;
    }
  }
});

test('search limit truncates results while total counts every match', () => {
  const limited = searchDocuments(INDEX, '', {}, { limit: 5 });
  assert.equal(limited.total, 17);
  assert.deepEqual(
    limited.results.map((result) => result.doc.id),
    ['activity:act-1', 'review:rev-1', PAGE_IDS.ray, 'comment:cmt-1', PAGE_IDS.world]
  );

  const zero = searchDocuments(INDEX, '', {}, { limit: 0 });
  assert.equal(zero.total, 17);
  assert.deepEqual(zero.results, []);

  const negative = searchDocuments(INDEX, '', {}, { limit: -4 });
  assert.equal(negative.total, 17);
  assert.deepEqual(negative.results, []);

  const fractional = searchDocuments(INDEX, '', {}, { limit: 2.9, now: '2026-12-18T00:00:00Z' });
  assert.equal(fractional.total, 17);
  assert.equal(fractional.results.length, 2);

  const queryLimited = searchDocuments(INDEX, 'voxel', { kinds: ['page'] }, { limit: 2 });
  assert.equal(queryLimited.total, 4);
  assert.equal(queryLimited.results.length, 2);
});

test('buildSnippet collapses whitespace, centers on the earliest term and never exceeds the limit', () => {
  const text =
    'Intro text padding before the real content. '.repeat(3) +
    'with   NEEDLE   inside ' +
    'lorem ipsum '.repeat(40) +
    'and second needle.';
  const snippet = buildSnippet(text, ['needle'], 80);
  assert.ok(snippet.length <= 80, 'length ' + snippet.length);
  assert.ok(snippet.startsWith('…'));
  assert.ok(snippet.endsWith('…'));
  assert.ok(snippet.includes('NEEDLE'), 'case is preserved');
  assert.ok(!snippet.includes('second needle'), 'snippet centers on the first match');
  assert.ok(snippet.indexOf('NEEDLE') < snippet.length / 2, 'first match sits in the leading part of the window');
  assert.ok(!/\s{2,}/.test(snippet));

  // The earliest matching term wins over a later alternative.
  const both = buildSnippet('alpha ' + 'x'.repeat(80) + ' bravo ' + 'y'.repeat(80) + ' charlie', ['charlie', 'bravo'], 60);
  assert.ok(both.includes('bravo'));
  assert.ok(!both.includes('charlie'));
  assert.ok(both.length <= 60);

  // Match at the very start: no leading ellipsis.
  const atStart = buildSnippet('NEEDLE ' + 'z '.repeat(100), ['needle'], 30);
  assert.ok(atStart.startsWith('NEEDLE'));
  assert.ok(atStart.endsWith('…'));
  assert.ok(atStart.length <= 30);

  // Match at the very end: no trailing ellipsis.
  const atEnd = buildSnippet('a '.repeat(120) + 'omega', ['omega'], 40);
  assert.ok(atEnd.startsWith('…'));
  assert.ok(atEnd.endsWith('omega'));
  assert.ok(atEnd.length <= 40);

  // No match: truncate from the beginning.
  const noMatch = buildSnippet('plain text '.repeat(50), ['absent'], 24);
  assert.ok(noMatch.startsWith('plain text'));
  assert.ok(noMatch.endsWith('…'));
  assert.ok(noMatch.length <= 24);

  // Short text is returned unchanged (after whitespace collapsing).
  assert.equal(buildSnippet('  short\n text  ', ['short'], 160), 'short text');
  assert.equal(buildSnippet('short text', [], 160), 'short text');
  assert.equal(buildSnippet('', ['x']), '');
  assert.equal(buildSnippet('some text', ['x'], 0), '');
  assert.equal(buildSnippet('some text', ['x'], -5), '');
  assert.equal(buildSnippet('some text', ['x'], Number.NaN), '');

  // Plain text only: markup is returned literally, never rewritten.
  assert.equal(buildSnippet('<b>not bold</b> & "quoted"', ['bold'], 160), '<b>not bold</b> & "quoted"');

  // Tiny budgets still respect the maximum length.
  for (const budget of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const tiny = buildSnippet('abcdefghij needle klmnopqrst', ['needle'], budget);
    assert.ok(tiny.length <= budget, 'budget ' + budget + ' produced "' + tiny + '"');
  }
  // Budgets large enough for the match plus both ellipses keep the whole match visible.
  for (const budget of [10, 11, 12, 20, 40, 160]) {
    const sample = buildSnippet('a '.repeat(120) + 'needle' + ' b'.repeat(120), ['needle'], budget);
    assert.ok(sample.length <= budget, 'budget ' + budget + ' length ' + sample.length);
    assert.ok(sample.includes('needle'), 'budget ' + budget + ' keeps the match visible: ' + sample);
  }
});

test('a 600-page index builds and searches quickly with the default limit', () => {
  const pages = Array.from({ length: 600 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, '0');
    const body = 'Common body text about voxel chunks and lighting. '.repeat(6);
    return {
      path: 'src/content/docs/proj-' + (index % 6) + '/guides/page-' + index + '.md',
      text:
        '---\ntitle: Guide ' +
        index +
        '\n---\n\n# Guide ' +
        index +
        '\n\n' +
        body +
        (index === 431 ? '\nUnique phrase: quokkapipeline available here.' : ''),
      updatedAt: '2026-11-' + day + 'T12:00:00Z',
    };
  });

  const started = performance.now();
  const bigIndex = buildSearchIndex({ pages });
  const built = performance.now();
  const unique = searchDocuments(bigIndex, 'quokkapipeline');
  const phrase = searchDocuments(bigIndex, '"unique phrase: quokkapipeline"');
  const common = searchDocuments(bigIndex, 'voxel chunks');
  const projectScoped = searchDocuments(bigIndex, '', { project: 'proj-3' });
  const elapsed = performance.now() - started;

  assert.equal(bigIndex.length, 600);
  assert.equal(unique.total, 1);
  assert.equal(unique.results[0].doc.path, 'src/content/docs/proj-5/guides/page-431.md');
  assert.equal(phrase.total, 1);
  assert.equal(common.total, 600);
  assert.equal(common.results.length, 50, 'default limit is 50');
  assert.equal(projectScoped.total, 100);
  assert.ok(common.results.every((result) => result.snippet.length <= 160));
  assert.ok(built - started < 1500);
  assert.ok(elapsed < 1500, 'large index search should stay fast, took ' + elapsed.toFixed(1) + 'ms');
  assert.ok(bigIndex.every((doc) => doc.project && doc.project.startsWith('proj-')));
});
