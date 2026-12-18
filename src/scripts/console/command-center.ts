/*
 * Global command palette (Ctrl/Cmd+K) and global search overlay.
 *
 * DOM-only controller: callers supply the commands and search function so the
 * palette never bypasses the console's permission or navigation guards.
 */
import { el } from '../editor/dom.ts';
import { skeletonState } from './skeleton.ts';
import type { CommandItem, SearchDoc, SearchFilters, SearchResult } from '../../lib/cms/models.ts';

export interface CommandCenterSearchOptions {
  query: string;
  filters: SearchFilters;
}

export interface CommandCenterOptions {
  getCommands: () => CommandItem[];
  search: (options: CommandCenterSearchOptions) => SearchResult[] | Promise<SearchResult[]>;
  onSelectResult: (doc: SearchDoc) => void | Promise<void>;
  projects: Array<{ slug: string; name: string }>;
  /** Optional initial query/filter for opening straight into search mode. */
  initialQuery?: string;
  mode?: 'commands' | 'search';
}

interface PaletteController {
  close: () => void;
}

let activeLayer: HTMLElement | null = null;

function trapFocus(layer: HTMLElement, event: KeyboardEvent): void {
  if (event.key !== 'Tab') return;
  const nodes = Array.from(layer.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter(
    (node) => !node.hidden && node.getClientRects().length > 0
  );
  if (!nodes.length) return;
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  const active = document.activeElement;
  if (!layer.contains(active) || active === layer) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

function filterCommandList(commands: CommandItem[], query: string): CommandItem[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return commands.slice();
  return commands
    .map((command) => {
      const haystack = [command.title, command.category, ...command.keywords].join(' ').toLowerCase();
      if (!terms.every((term) => haystack.includes(term))) return null;
      let score = 0;
      const title = command.title.toLowerCase();
      for (const term of terms) {
        if (title === term) score += 30;
        else if (title.startsWith(term)) score += 18;
        else if (title.split(/\s+/).some((word) => word.startsWith(term))) score += 12;
        else if (title.includes(term)) score += 8;
        else score += 2;
      }
      return { command, score };
    })
    .filter((entry): entry is { command: CommandItem; score: number } => entry !== null)
    .sort((a, b) => b.score - a.score || a.command.title.localeCompare(b.command.title))
    .map((entry) => entry.command);
}

export function openCommandCenter(options: CommandCenterOptions): PaletteController {
  if (typeof document === 'undefined') return { close: () => undefined };
  // Only one palette/search overlay at a time.
  if (activeLayer) activeLayer.remove();

  const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  let mode: 'commands' | 'search' = options.mode ?? 'commands';
  let selectedIndex = 0;
  let results: Array<{ kind: 'command'; command: CommandItem } | { kind: 'result'; result: SearchResult }> = [];
  let searchSeq = 0;
  let destroyed = false;

  const layer = el('div', { class: 'ad-palette-layer', 'data-testid': 'command-center' });
  const backdrop = el('div', { class: 'ad-palette-backdrop' });
  const panel = el('div', {
    class: 'ad-palette',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': mode === 'search' ? 'Global search' : 'Command palette',
    tabindex: '-1',
  });
  const searchRow = el('div', { class: 'ad-palette-search-row' });
  const input = el('input', {
    class: 'ad-palette-input',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: mode === 'search' ? 'Search documents, assets, templates, snippets, comments, activity…' : 'Type a command or search…',
    'aria-label': mode === 'search' ? 'Search documentation workspace' : 'Command palette',
    'data-testid': mode === 'search' ? 'global-search-input' : 'command-palette-input',
  });
  input.value = options.initialQuery ?? '';
  const modePill = el('span', { class: 'ad-pill ad-tone-info', text: mode === 'search' ? 'Search' : 'Commands' });
  const escHint = el('span', { class: 'ad-palette-esc', text: 'Esc' });
  searchRow.append(input, modePill, escHint);

  const filtersRow = el('div', { class: 'ad-palette-filters', 'data-testid': 'global-search-filters' });
  const kindSelect = el('select', { class: 'ad-select', 'aria-label': 'Filter result type', 'data-testid': 'global-search-kind' });
  for (const [value, label] of [
    ['', 'All types'],
    ['page', 'Pages'],
    ['asset', 'Assets'],
    ['template', 'Templates'],
    ['snippet', 'Snippets'],
    ['block', 'Reusable blocks'],
    ['comment', 'Comments'],
    ['review', 'Reviews'],
    ['activity', 'Activity'],
    ['redirect', 'Redirects'],
  ] as const) {
    kindSelect.append(el('option', { value, text: label }));
  }
  const projectSelect = el('select', { class: 'ad-select', 'aria-label': 'Filter project', 'data-testid': 'global-search-project' });
  projectSelect.append(el('option', { value: '', text: 'All projects' }));
  for (const project of options.projects) projectSelect.append(el('option', { value: project.slug, text: project.name }));
  const healthSelect = el('select', { class: 'ad-select', 'aria-label': 'Filter by health', 'data-testid': 'global-search-health' });
  healthSelect.append(el('option', { value: '', text: 'Any health' }), el('option', { value: 'healthy', text: 'Healthy' }), el('option', { value: 'issues', text: 'Has issues' }));
  const switchButton = el('button', {
    class: 'ad-btn ghost small',
    type: 'button',
    text: mode === 'search' ? 'Commands' : 'Search all content',
    'data-testid': 'command-center-mode',
  });
  filtersRow.append(kindSelect, projectSelect, healthSelect, switchButton);
  filtersRow.hidden = mode !== 'search';

  const list = el('div', { class: 'ad-palette-list', role: 'listbox', 'data-testid': 'command-center-list' });
  const footer = el('div', { class: 'ad-palette-footer' });
  const status = el('span', { 'data-testid': 'command-center-status' });
  footer.append(
    el('span', { text: '↑↓ navigate · Enter open · Esc close' }),
    el('span', { class: 'ad-studio-spacer' }),
    status
  );
  panel.append(searchRow, filtersRow, list, footer);
  layer.append(backdrop, panel);
  document.body.append(layer);
  activeLayer = layer;

  const close = (): void => {
    if (destroyed) return;
    destroyed = true;
    document.removeEventListener('keydown', onKeydown, true);
    layer.remove();
    if (activeLayer === layer) activeLayer = null;
    if (returnFocus && returnFocus.isConnected) returnFocus.focus();
  };

  const paintSelection = (): void => {
    const nodes = Array.from(list.querySelectorAll<HTMLElement>('[data-palette-index]'));
    for (const node of nodes) {
      const index = Number(node.dataset.paletteIndex);
      const selected = index === selectedIndex;
      node.classList.toggle('is-selected', selected);
      node.setAttribute('aria-selected', selected ? 'true' : 'false');
      if (selected) {
        try {
          node.scrollIntoView({ block: 'nearest' });
        } catch {
          /* older browsers */
        }
      }
    }
    status.textContent = results.length
      ? selectedIndex + 1 + ' of ' + results.length + (mode === 'search' ? ' results' : ' commands')
      : 'No results';
  };

  const runCommand = (command: CommandItem): void => {
    close();
    try {
      void Promise.resolve(command.run()).catch(() => undefined);
    } catch {
      /* the command reports its own errors */
    }
  };

  const chooseResult = (result: SearchResult): void => {
    close();
    void Promise.resolve(options.onSelectResult(result.doc)).catch(() => undefined);
  };

  const renderCommands = (): void => {
    const commands = filterCommandList(options.getCommands(), input.value);
    results = commands.map((command) => ({ kind: 'command' as const, command }));
    if (selectedIndex >= results.length) selectedIndex = Math.max(0, results.length - 1);
    list.replaceChildren();
    if (!commands.length) {
      list.append(el('div', { class: 'ad-palette-empty', text: 'No matching commands.' }));
      paintSelection();
      return;
    }
    const groups = new Map<string, CommandItem[]>();
    for (const command of commands) {
      const group = groups.get(command.category) ?? [];
      group.push(command);
      groups.set(command.category, group);
    }
    let flatIndex = 0;
    for (const [category, items] of groups) {
      list.append(el('div', { class: 'ad-palette-group', text: category }));
      for (const command of items) {
        const index = flatIndex;
        flatIndex += 1;
        const row = el(
          'button',
          {
            type: 'button',
            class: 'ad-palette-item' + (index === selectedIndex ? ' is-selected' : ''),
            role: 'option',
            'aria-selected': index === selectedIndex ? 'true' : 'false',
            'data-testid': 'command-item-' + command.id,
            'data-palette-index': String(index),
          },
          el('span', { class: 'ad-palette-item-icon', 'aria-hidden': 'true', text: category.slice(0, 1) }),
          el(
            'span',
            { class: 'ad-palette-item-main' },
            el('span', { class: 'ad-palette-item-title', text: command.title }),
            el('span', { class: 'ad-palette-item-sub', text: [command.category, ...command.keywords.slice(0, 3)].join(' · ') })
          ),
          command.shortcut ? el('span', { class: 'ad-palette-item-kbd', text: command.shortcut }) : null
        );
        row.addEventListener('mousedown', (event) => event.preventDefault());
        row.addEventListener('mouseenter', () => {
          selectedIndex = index;
          paintSelection();
        });
        row.addEventListener('click', () => runCommand(command));
        list.append(row);
      }
    }
    paintSelection();
  };

  const renderSearch = (loading = false): void => {
    const term = input.value.trim();
    if (loading) {
      list.replaceChildren(skeletonState({ text: 'Searching the repository index…', testid: 'global-search-loading', variant: 'list' }));
      status.textContent = 'Searching…';
      return;
    }
    if (!term && !kindSelect.value && !projectSelect.value && !healthSelect.value) {
      results = [];
      list.replaceChildren(
        el('div', {
          class: 'ad-palette-empty',
          'data-testid': 'global-search-hint',
          text: 'Type to search pages, headings, code, frontmatter, assets, templates, snippets, comments, reviews and activity. Filters can browse without a query.',
        })
      );
      paintSelection();
      return;
    }
    const filters: SearchFilters = {};
    if (kindSelect.value) filters.kinds = [kindSelect.value as SearchDoc['kind']];
    if (projectSelect.value) filters.project = projectSelect.value;
    if (healthSelect.value) filters.health = healthSelect.value as 'healthy' | 'issues';
    const seq = ++searchSeq;
    const finish = (found: SearchResult[]): void => {
      if (destroyed || seq !== searchSeq) return;
      results = found.map((result) => ({ kind: 'result' as const, result }));
      if (selectedIndex >= results.length) selectedIndex = Math.max(0, results.length - 1);
      list.replaceChildren();
      if (!found.length) {
        list.append(el('div', { class: 'ad-palette-empty', 'data-testid': 'global-search-empty', text: 'No content matches that search and filter combination.' }));
        paintSelection();
        return;
      }
      found.forEach((result, index) => {
        const doc = result.doc;
        const row = el(
          'button',
          {
            type: 'button',
            class: 'ad-palette-item' + (index === selectedIndex ? ' is-selected' : ''),
            role: 'option',
            'aria-selected': index === selectedIndex ? 'true' : 'false',
            'data-testid': 'search-result',
            'data-search-kind': doc.kind,
            'data-search-path': doc.path ?? '',
            'data-palette-index': String(index),
          },
          el('span', { class: 'ad-palette-item-icon', 'aria-hidden': 'true', text: doc.kind.slice(0, 2) }),
          el(
            'span',
            { class: 'ad-palette-item-main' },
            el('span', { class: 'ad-palette-item-title', text: doc.title }),
            el('span', { class: 'ad-palette-item-sub', text: [doc.subtitle, doc.path, doc.status].filter(Boolean).join(' · ') }),
            result.snippet ? el('span', { class: 'ad-palette-item-snippet', text: result.snippet }) : null
          )
        );
        row.addEventListener('mousedown', (event) => event.preventDefault());
        row.addEventListener('mouseenter', () => {
          selectedIndex = index;
          paintSelection();
        });
        row.addEventListener('click', () => chooseResult(result));
        list.append(row);
      });
      paintSelection();
    };
    try {
      const found = options.search({ query: term, filters });
      if (found instanceof Promise) {
        renderSearch(true);
        void found.then(finish).catch(() => finish([]));
      } else {
        finish(found);
      }
    } catch {
      finish([]);
    }
  };

  const render = (): void => {
    selectedIndex = 0;
    list.replaceChildren();
    if (mode === 'search') renderSearch();
    else renderCommands();
  };

  const syncMode = (): void => {
    const searchMode = mode === 'search';
    filtersRow.hidden = !searchMode;
    modePill.textContent = searchMode ? 'Search' : 'Commands';
    panel.setAttribute('aria-label', searchMode ? 'Global search' : 'Command palette');
    input.placeholder = searchMode ? 'Search documents, assets, templates, snippets, comments, activity…' : 'Type a command or search…';
    input.dataset.testid = searchMode ? 'global-search-input' : 'command-palette-input';
    input.setAttribute('aria-label', searchMode ? 'Search documentation workspace' : 'Command palette');
    switchButton.textContent = searchMode ? 'Commands' : 'Search all content';
    render();
  };

  const activate = (): void => {
    const entry = results[selectedIndex];
    if (!entry) return;
    if (entry.kind === 'command') runCommand(entry.command);
    else chooseResult(entry.result);
  };

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === 'Tab') {
      trapFocus(panel, event);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!results.length) return;
      selectedIndex = (selectedIndex + 1) % results.length;
      paintSelection();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!results.length) return;
      selectedIndex = (selectedIndex - 1 + results.length) % results.length;
      paintSelection();
      return;
    }
    if (event.key === 'Home' && results.length) {
      event.preventDefault();
      selectedIndex = 0;
      paintSelection();
      return;
    }
    if (event.key === 'End' && results.length) {
      event.preventDefault();
      selectedIndex = results.length - 1;
      paintSelection();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      activate();
    }
  };

  input.addEventListener('input', () => {
    selectedIndex = 0;
    if (mode === 'search') renderSearch();
    else renderCommands();
  });
  kindSelect.addEventListener('change', () => {
    selectedIndex = 0;
    renderSearch();
  });
  projectSelect.addEventListener('change', () => {
    selectedIndex = 0;
    renderSearch();
  });
  healthSelect.addEventListener('change', () => {
    selectedIndex = 0;
    renderSearch();
  });
  switchButton.addEventListener('click', () => {
    mode = mode === 'search' ? 'commands' : 'search';
    syncMode();
    input.focus();
  });
  backdrop.addEventListener('click', close);
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') return;
  });
  document.addEventListener('keydown', onKeydown, true);
  layer.addEventListener('mousedown', (event) => {
    if (event.target === layer) close();
  });

  render();
  window.setTimeout(() => {
    if (!destroyed) input.focus();
  }, 0);

  return { close };
}

export function isCommandCenterOpen(): boolean {
  return activeLayer !== null;
}
