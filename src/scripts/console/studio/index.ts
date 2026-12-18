/*
 * Studio shell: module navigation, loading/error boundary, caching and module mounting.
 *
 * The shell is created once per Studio session. Each module renders into its
 * own container on first open; switching tabs hides the previous container and
 * shows the cached one (preserving DOM state, scroll position and in-flight
 * requests) instead of re-fetching everything. The explicit Refresh button (or
 * ctx.refresh) invalidates the current module; repository mutations invalidate
 * the other cached modules through ctx.repositoryChanged().
 */
import { el } from '../../editor/dom.ts';
import {
  STUDIO_MODULES,
  type StudioContext,
  type StudioModuleId,
  type StudioModuleRenderer,
} from './types.ts';
import { errorState, loadingState } from './ui.ts';

const MODULE_LOADERS: Record<StudioModuleId, () => Promise<{ render: StudioModuleRenderer }>> = {
  overview: () => import('./overview.ts'),
  history: () => import('./history.ts'),
  publishing: () => import('./publishing.ts'),
  content: () => import('./content.ts'),
  health: () => import('./health.ts'),
  seo: () => import('./seo.ts'),
  insights: () => import('./insights.ts'),
  collaboration: () => import('./collaboration.ts'),
  automation: () => import('./automation.ts'),
  portability: () => import('./portability.ts'),
  preferences: () => import('./preferences.ts'),
};

interface ModuleCacheEntry {
  key: string;
  container: HTMLElement;
  scrollTop: number;
}

type ModuleOptions = { path?: string; assetPath?: string };

export interface StudioController {
  render: (host: HTMLElement, module: StudioModuleId, options?: ModuleOptions) => Promise<void>;
  refresh: (host: HTMLElement, module: StudioModuleId, options?: ModuleOptions) => Promise<void>;
  invalidateExcept: (module: StudioModuleId) => void;
  isMounted: (host: HTMLElement) => boolean;
  currentModule: () => StudioModuleId;
  destroy: () => void;
}

export function createStudioController(ctx: StudioContext): StudioController {
  let current: StudioModuleId = 'overview';
  let destroyed = false;
  let hostEl: HTMLElement | null = null;
  let chrome: HTMLElement | null = null;
  let contentHost: HTMLElement | null = null;
  let tabButtons = new Map<StudioModuleId, HTMLButtonElement>();
  let crumbPath: HTMLElement | null = null;
  let crumbAsset: HTMLElement | null = null;
  const cache = new Map<StudioModuleId, ModuleCacheEntry>();
  const commandsByModule = new Map<StudioModuleId, Parameters<StudioContext['registerCommands']>[0]>();

  const allowedModules = (): typeof STUDIO_MODULES =>
    STUDIO_MODULES.filter((def) => !def.permission || ctx.can(def.permission));

  /** Scope context.registerCommands so cached modules can re-register their palette commands. */
  const moduleContext = (module: StudioModuleId): StudioContext => {
    const scoped = Object.create(ctx) as StudioContext;
    Object.defineProperty(scoped, 'registerCommands', {
      value: (commands: Parameters<StudioContext['registerCommands']>[0]) => {
        commandsByModule.set(module, commands);
        if (current === module) ctx.registerCommands(commands);
      },
    });
    return scoped;
  };

  const buildNav = (): HTMLElement => {
    const nav = el('nav', { class: 'ad-studio-nav', 'aria-label': 'Documentation Studio modules' });
    const scopeLabel = ctx.project ? ctx.project.name : 'Site scope';
    crumbPath = el('span', { hidden: true });
    crumbAsset = el('span', { hidden: true });
    const crumbs = el(
      'div',
      { class: 'ad-studio-crumbs' },
      el('strong', { text: 'Documentation Studio' }),
      el('span', { text: '· ' + scopeLabel }),
      crumbPath,
      crumbAsset
    );
    const refreshButton = el('button', {
      type: 'button',
      class: 'ad-btn ghost small',
      text: 'Refresh',
      title: 'Reload this Studio module from GitHub',
      'data-testid': 'studio-refresh',
    });
    refreshButton.addEventListener('click', () => {
      void ctx.refresh();
    });
    nav.append(el('div', { class: 'ad-studio-nav-top' }, crumbs, el('span', { class: 'ad-studio-spacer' }), refreshButton));

    const tabs = el('div', { class: 'ad-studio-tabs', role: 'tablist', 'aria-label': 'Studio workspace areas' });
    tabButtons = new Map();
    for (const def of allowedModules()) {
      const button = el('button', {
        type: 'button',
        class: 'ad-studio-tab',
        role: 'tab',
        'aria-selected': 'false',
        title: def.description,
        'data-testid': 'studio-tab-' + def.id,
      });
      button.append(
        el('span', { class: 'ad-studio-tab-dot', 'aria-hidden': 'true' }),
        el('span', { text: def.label })
      );
      button.addEventListener('click', () => {
        if (def.id === current) return;
        void ctx.openModule(def.id);
      });
      tabButtons.set(def.id, button);
      tabs.append(button);
    }
    nav.append(tabs);
    return nav;
  };

  const updateNav = (active: StudioModuleId, options: ModuleOptions): void => {
    for (const [id, button] of tabButtons) {
      const selected = id === active;
      button.classList.toggle('is-active', selected);
      button.setAttribute('aria-selected', selected ? 'true' : 'false');
    }
    if (crumbPath) {
      crumbPath.hidden = !options.path;
      crumbPath.textContent = options.path ? '· ' + options.path : '';
    }
    if (crumbAsset) {
      crumbAsset.hidden = !options.assetPath;
      crumbAsset.textContent = options.assetPath ? '· ' + options.assetPath : '';
    }
  };

  const ensureChrome = (host: HTMLElement): void => {
    if (hostEl === host && chrome && contentHost && chrome.isConnected) return;
    hostEl = host;
    cache.clear();
    commandsByModule.clear();
    contentHost = el('div', { class: 'ad-studio-content' });
    chrome = el('div', { class: 'ad-studio' }, buildNav(), contentHost);
    host.replaceChildren(chrome);
  };

  const saveScroll = (): void => {
    if (!contentHost) return;
    const active = cache.get(current);
    if (active) active.scrollTop = contentHost.scrollTop;
  };

  const showEntry = (module: StudioModuleId, entry: ModuleCacheEntry, options: ModuleOptions): void => {
    if (!contentHost) return;
    current = module;
    for (const [id, cached] of cache) cached.container.hidden = id !== module;
    updateNav(module, options);
    ctx.registerCommands(commandsByModule.get(module) ?? []);
    contentHost.scrollTop = entry.scrollTop;
  };

  const focusKey = (options: ModuleOptions): string => (options.path ?? '') + '\u0000' + (options.assetPath ?? '');

  const render = async (host: HTMLElement, module: StudioModuleId, options: ModuleOptions = {}): Promise<void> => {
    if (destroyed) return;
    const def = STUDIO_MODULES.find((entry) => entry.id === module) ?? STUDIO_MODULES[0];
    ensureChrome(host);
    if (!contentHost || !chrome) return;

    const allowed = !def.permission || ctx.can(def.permission);
    if (!allowed) {
      saveScroll();
      current = module;
      for (const cached of cache.values()) cached.container.hidden = true;
      updateNav(module, options);
      ctx.registerCommands([]);
      contentHost.replaceChildren(
        errorState('Your workspace role (' + ctx.role + ') does not include access to ' + def.label + '.', undefined, 'studio-denied')
      );
      return;
    }

    const key = focusKey(options);
    const existing = cache.get(module);
    if (existing && existing.key === key) {
      showEntry(module, existing, options);
      return;
    }

    saveScroll();
    if (existing) {
      existing.container.remove();
      cache.delete(module);
      commandsByModule.delete(module);
    }

    const container = el('div', { class: 'ad-studio-container', 'data-testid': 'studio-module-' + module });
    container.append(loadingState('Loading ' + def.label + '…', 'studio-loading'));
    const entry: ModuleCacheEntry = { key, container, scrollTop: 0 };
    cache.set(module, entry);
    contentHost.append(container);
    showEntry(module, entry, options);

    try {
      const loaded = await MODULE_LOADERS[module]();
      if (destroyed || cache.get(module) !== entry) return;
      entry.container.replaceChildren();
      await loaded.render(entry.container, moduleContext(module));
    } catch (err) {
      if (destroyed || cache.get(module) !== entry) return;
      const message = err instanceof Error && err.message ? err.message : String(err);
      entry.container.replaceChildren(
        errorState(message, () => {
          void refresh(host, module, options);
        })
      );
    }
  };

  const refresh = async (host: HTMLElement, module: StudioModuleId, options: ModuleOptions = {}): Promise<void> => {
    if (destroyed) return;
    const entry = cache.get(module);
    if (entry) {
      entry.container.remove();
      cache.delete(module);
      commandsByModule.delete(module);
    }
    await render(host, module, options);
  };

  const invalidateExcept = (keep: StudioModuleId): void => {
    for (const [id, entry] of [...cache]) {
      if (id === keep) continue;
      entry.container.remove();
      cache.delete(id);
      commandsByModule.delete(id);
    }
  };

  return {
    render,
    refresh,
    invalidateExcept,
    isMounted: (host: HTMLElement) => hostEl === host && Boolean(chrome && chrome.isConnected),
    currentModule: () => current,
    destroy: () => {
      destroyed = true;
      for (const entry of cache.values()) entry.container.remove();
      cache.clear();
      commandsByModule.clear();
      chrome = null;
      contentHost = null;
      hostEl = null;
    },
  };
}
