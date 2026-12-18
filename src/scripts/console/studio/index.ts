/*
 * Studio shell: module navigation, loading/error boundary and module mounting.
 *
 * Each module is loaded on demand and receives the host container plus the
 * shared StudioContext. Chrome with a loading state paints immediately while a
 * module fetches its repository data; when rendering finishes the module's
 * container replaces the loading placeholder.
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

export interface StudioController {
  render: (host: HTMLElement, module: StudioModuleId, options?: { path?: string; assetPath?: string }) => Promise<void>;
  currentModule: () => StudioModuleId;
  destroy: () => void;
}

export function createStudioController(ctx: StudioContext): StudioController {
  let current: StudioModuleId = 'overview';
  let destroyed = false;
  let renderSeq = 0;

  const allowedModules = (): typeof STUDIO_MODULES =>
    STUDIO_MODULES.filter((def) => !def.permission || ctx.can(def.permission));

  const moduleNav = (
    active: StudioModuleId,
    options: { path?: string; assetPath?: string },
    refresh: () => void
  ): HTMLElement => {
    const nav = el('nav', { class: 'ad-studio-nav', 'aria-label': 'Documentation Studio modules' });
    const scopeLabel = ctx.project ? ctx.project.name : 'Site scope';
    const crumbs = el(
      'div',
      { class: 'ad-studio-crumbs' },
      el('strong', { text: 'Documentation Studio' }),
      el('span', { text: '· ' + scopeLabel }),
      options.path ? el('span', { text: '· ' + options.path }) : null,
      options.assetPath ? el('span', { text: '· ' + options.assetPath }) : null
    );
    const refreshButton = el('button', {
      type: 'button',
      class: 'ad-btn ghost small',
      text: 'Refresh',
      title: 'Reload this Studio module from GitHub',
      'data-testid': 'studio-refresh',
    });
    refreshButton.addEventListener('click', refresh);
    nav.append(el('div', { class: 'ad-studio-nav-top' }, crumbs, el('span', { class: 'ad-studio-spacer' }), refreshButton));

    const tabs = el('div', { class: 'ad-studio-tabs', role: 'tablist', 'aria-label': 'Studio workspace areas' });
    for (const def of allowedModules()) {
      const button = el('button', {
        type: 'button',
        class: 'ad-studio-tab' + (def.id === active ? ' is-active' : ''),
        role: 'tab',
        'aria-selected': def.id === active ? 'true' : 'false',
        title: def.description,
        'data-testid': 'studio-tab-' + def.id,
      });
      button.append(
        el('span', { class: 'ad-studio-tab-dot', 'aria-hidden': 'true' }),
        el('span', { text: def.label })
      );
      button.addEventListener('click', () => {
        if (def.id === active) return;
        void ctx.openModule(def.id);
      });
      tabs.append(button);
    }
    nav.append(tabs);
    return nav;
  };

  const render = async (
    host: HTMLElement,
    module: StudioModuleId,
    options: { path?: string; assetPath?: string } = {}
  ): Promise<void> => {
    if (destroyed) return;
    const seq = ++renderSeq;
    current = module;
    const def = STUDIO_MODULES.find((entry) => entry.id === module) ?? STUDIO_MODULES[0];
    const allowed = !def.permission || ctx.can(def.permission);

    const contentHost = el('div', { class: 'ad-studio-content' });
    const chrome = el(
      'div',
      { class: 'ad-studio' },
      moduleNav(module, options, () => {
        void render(host, current, options);
      }),
      contentHost
    );
    if (!allowed) {
      contentHost.append(
        errorState('Your workspace role (' + ctx.role + ') does not include access to ' + def.label + '.', undefined, 'studio-denied')
      );
      host.replaceChildren(chrome);
      return;
    }
    const loading = loadingState('Loading ' + def.label + '…', 'studio-loading');
    contentHost.append(loading);
    host.replaceChildren(chrome);

    const container = el('div', { class: 'ad-studio-container', 'data-testid': 'studio-module-' + module });
    try {
      const loaded = await MODULE_LOADERS[module]();
      if (destroyed || seq !== renderSeq) return;
      // Mount before render so modules' host.isConnected guards stay true after initial awaits.
      contentHost.replaceChildren(container);
      await loaded.render(container, ctx);
    } catch (err) {
      if (destroyed || seq !== renderSeq) return;
      const message = err instanceof Error && err.message ? err.message : String(err);
      contentHost.replaceChildren(
        errorState(message, () => {
          void render(host, module, options);
        })
      );
    }
  };

  return {
    render,
    currentModule: () => current,
    destroy: () => {
      destroyed = true;
      renderSeq += 1;
    },
  };
}
