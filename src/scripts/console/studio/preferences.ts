/*
 * Studio module: Workspace preferences.
 *
 * Preferences are stored in browser localStorage (non-sensitive UI state only)
 * and applied immediately through ctx.savePreferences().
 */
import type { StudioContext } from './types.ts';
import { DEFAULT_WORKSPACE_PREFERENCES, type WorkspacePreferences } from '../../../lib/cms/models.ts';
import {
  DASHBOARD_WIDGETS,
  SHORTCUTS,
  formatShortcut,
  moveWidget,
  setWidgetVisible,
  visibleWidgetIds,
} from '../../../lib/cms/workspace.ts';
import { button, checkbox, el, field, moduleHeader, notice, panel, selectInput } from './ui.ts';

export function render(host: HTMLElement, ctx: StudioContext): void {
  host.replaceChildren();
  const prefs = () => ctx.preferences;
  const noticeHost = el('div', { 'data-testid': 'preferences-notice' });
  const renderNotice = (message: string): void => {
    noticeHost.replaceChildren(notice(message, 'ok'));
  };
  const save = (next: WorkspacePreferences, message = 'Preferences saved.'): void => {
    ctx.savePreferences(next);
    renderNotice(message);
  };

  const head = moduleHeader(
    'Workspace preferences',
    'UI density, editor defaults, dashboard widgets and keyboard shortcuts. Stored in this browser only.',
    [
      button('Reset to defaults', () => {
        void (async () => {
          const confirmed = await ctx.confirm({
            title: 'Reset workspace preferences?',
            message: 'Restore default density, font sizes, widget visibility and editor defaults in this browser?',
            detail: 'Repository content and local drafts are not affected.',
            confirmLabel: 'Reset preferences',
          });
          if (!confirmed) return;
          save({ ...DEFAULT_WORKSPACE_PREFERENCES }, 'Workspace preferences reset.');
          render(host, ctx);
        })();
      }, { testid: 'preferences-reset' }),
    ]
  );

  /* ------------------------------------------------------------ appearance */
  const themeButton = button(
    'Toggle light / dark theme',
    () => {
      const root = document.documentElement;
      const next = root.dataset.theme === 'light' ? 'dark' : 'light';
      root.dataset.theme = next;
      try {
        localStorage.setItem('vw.docs.theme', next);
      } catch {
        /* private mode: theme still applies for this tab */
      }
      ctx.toast('ok', 'Theme changed', 'Now using ' + next + ' mode.');
    },
    { testid: 'preferences-theme' }
  );
  const density = selectInput(
    [
      ['comfortable', 'Comfortable'],
      ['compact', 'Compact'],
    ],
    { value: prefs().density, testid: 'preferences-density', label: 'Density' }
  );
  density.addEventListener('change', () => save({ ...prefs(), density: density.value as WorkspacePreferences['density'] }));
  const fontSize = selectInput(
    [
      ['small', 'Small'],
      ['medium', 'Medium'],
      ['large', 'Large'],
    ],
    { value: prefs().fontSize, testid: 'preferences-font-size', label: 'Interface font size' }
  );
  fontSize.addEventListener('change', () => save({ ...prefs(), fontSize: fontSize.value as WorkspacePreferences['fontSize'] }));
  const editorFont = selectInput(
    [
      ['small', 'Small'],
      ['medium', 'Medium'],
      ['large', 'Large'],
    ],
    { value: prefs().editorFontSize, testid: 'preferences-editor-font', label: 'Editor font size' }
  );
  editorFont.addEventListener('change', () => save({ ...prefs(), editorFontSize: editorFont.value as WorkspacePreferences['editorFontSize'] }));
  const editorWidth = selectInput(
    [
      ['wide', 'Wide canvas'],
      ['narrow', 'Narrow reading column'],
    ],
    { value: prefs().editorWidth, testid: 'preferences-editor-width', label: 'Editor content width' }
  );
  editorWidth.addEventListener('change', () => save({ ...prefs(), editorWidth: editorWidth.value as WorkspacePreferences['editorWidth'] }));
  const defaultMode = selectInput(
    [
      ['edit', 'Visual editor'],
      ['source', 'Markdown/MDX source'],
      ['preview', 'Preview'],
    ],
    { value: prefs().defaultEditorMode, testid: 'preferences-default-mode', label: 'Default editor mode' }
  );
  defaultMode.addEventListener('change', () => save({ ...prefs(), defaultEditorMode: defaultMode.value as WorkspacePreferences['defaultEditorMode'] }));
  const sidebarPref = checkbox('Start with the explorer rail collapsed on narrow screens', prefs().sidebarCollapsed, 'preferences-sidebar-collapsed');
  sidebarPref.input.addEventListener('change', () => save({ ...prefs(), sidebarCollapsed: sidebarPref.input.checked }));

  const appearance = panel(
    'Appearance and editor',
    [
      el('div', { class: 'ad-studio-fields' },
        field('Theme', el('div', {}, themeButton)),
        field('Density', density, 'Compact reduces spacing in Studio panels and tables.'),
        field('Interface font size', fontSize),
        field('Editor font size', editorFont),
        field('Editor content width', editorWidth, 'Wide uses the full editor canvas; narrow centers a reading column.'),
        field('Default editor mode', defaultMode, 'Applied when a page opens in the editor.'),
        el('div', { class: 'full' }, sidebarPref.label)
      ),
    ],
    { testid: 'preferences-appearance' }
  );

  /* --------------------------------------------------------------- widgets */
  const listHost = el('div', { class: 'ad-studio-list', 'data-testid': 'preferences-widgets' });
  const renderWidgets = (): void => {
    listHost.replaceChildren();
    const visible = visibleWidgetIds(prefs());
    for (const widget of DASHBOARD_WIDGETS) {
      const isVisible = visible.includes(widget.id);
      const visibleIndex = visible.indexOf(widget.id);
      const row = el(
        'div',
        { class: 'ad-studio-widget-row' + (isVisible ? '' : ' is-hidden'), 'data-widget': widget.id },
        el(
          'div',
          { class: 'ad-studio-widget-main' },
          el('span', { class: 'ad-studio-widget-name', text: widget.label }),
          el('span', { class: 'ad-studio-widget-desc', text: widget.description })
        ),
        button('Up', () => {
          if (!isVisible || visibleIndex <= 0) return;
          save(moveWidget(prefs(), widget.id, -1), widget.label + ' moved up.');
          renderWidgets();
        }, { variant: 'ghost', disabled: !isVisible || visibleIndex <= 0, title: 'Move widget earlier', testid: 'widget-up-' + widget.id }),
        button('Down', () => {
          if (!isVisible || visibleIndex < 0 || visibleIndex >= visible.length - 1) return;
          save(moveWidget(prefs(), widget.id, 1), widget.label + ' moved down.');
          renderWidgets();
        }, { variant: 'ghost', disabled: !isVisible || visibleIndex >= visible.length - 1, title: 'Move widget later', testid: 'widget-down-' + widget.id }),
        button(isVisible ? 'Hide' : 'Show', () => {
          save(setWidgetVisible(prefs(), widget.id, !isVisible), widget.label + (isVisible ? ' hidden.' : ' shown.'));
          renderWidgets();
        }, { testid: 'widget-toggle-' + widget.id })
      );
      listHost.append(row);
    }
  };
  renderWidgets();
  const widgetsPanel = panel(
    'Dashboard widgets',
    [
      el('p', {
        text: 'Choose which widgets appear on the Dashboard and their order. Hidden widgets keep their configuration and can be shown again later.',
      }),
      listHost,
    ],
    { testid: 'preferences-dashboard-widgets' }
  );

  /* ------------------------------------------------------------- shortcuts */
  const shortcutRows = SHORTCUTS.map((shortcut) =>
    el(
      'div',
      { class: 'ad-studio-list-item' },
      el(
        'div',
        { class: 'ad-studio-list-main' },
        el('span', { class: 'ad-studio-list-title', text: shortcut.label }),
        el('span', { class: 'ad-studio-muted', text: shortcut.description ?? '' })
      ),
      el('span', { class: 'ad-pill ad-tone-neutral', text: formatShortcut(shortcut) })
    )
  );
  const shortcutsPanel = panel(
    'Keyboard shortcuts',
    [
      el('p', { text: 'Ctrl/Cmd+K opens the command palette; inside the visual editor the link dialog uses Ctrl/Cmd+Shift+K. Shortcuts are ignored while an IME composition is active.' }),
      el('div', { class: 'ad-studio-list', 'data-testid': 'preferences-shortcuts' }, ...shortcutRows),
    ],
    { testid: 'preferences-shortcuts-panel' }
  );

  const recent = prefs().recentDocuments;
  const recentPanel = panel(
    'Recent documents',
    recent.length
      ? [
          el(
            'div',
            { class: 'ad-studio-list' },
            ...recent.map((path) =>
              el(
                'div',
                { class: 'ad-studio-list-item' },
                el('div', { class: 'ad-studio-list-main' }, el('span', { class: 'ad-studio-path', text: path })),
                button('Open', () => void ctx.openPage(path), { variant: 'ghost', testid: 'recent-open' })
              )
            )
          ),
        ]
      : [el('p', { class: 'ad-studio-muted', text: 'Documents you open will appear here for quick access.' })],
    { testid: 'preferences-recents' }
  );

  host.append(
    el(
      'div',
      { class: 'ad-studio-stack' },
      head,
      noticeHost,
      appearance,
      widgetsPanel,
      el('div', { class: 'ad-studio-grid cols-2' }, shortcutsPanel, recentPanel)
    )
  );
}
