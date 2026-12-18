/*
 * Skeleton loading placeholders shared by the console and Studio.
 *
 * Each skeleton mirrors the structure of the view that is loading (header,
 * tabs, panels, rows, cards, editor, dashboard) instead of showing a spinner.
 * Loading text is kept for assistive technology only via a visually hidden
 * status label; the visible placeholder is aria-hidden so screen readers do
 * not announce decorative blocks.
 */
import { el } from '../editor/dom.ts';

export type SkeletonVariant =
  | 'module'
  | 'overview'
  | 'dashboard'
  | 'studio'
  | 'editor'
  | 'home'
  | 'cards'
  | 'list'
  | 'table'
  | 'form'
  | 'preview'
  | 'compare'
  | 'inline';

export interface SkeletonStateOptions {
  text?: string;
  testid?: string;
  variant?: SkeletonVariant;
}

const ROW_WIDTHS: ReadonlyArray<[string, string]> = [
  ['74%', '44%'],
  ['62%', '36%'],
  ['80%', '50%'],
  ['68%', '40%'],
  ['72%', '34%'],
];

function block(className: string, style?: string): HTMLElement {
  return el('span', { class: 'ad-skeleton-block ' + className, ...(style ? { style } : {}) });
}

function line(width: string, height?: string): HTMLElement {
  return block('ad-skeleton-line', 'width:' + width + (height ? ';height:' + height : ''));
}

function buttonBlock(width = '5.5rem'): HTMLElement {
  return block('ad-skeleton-btn', 'width:' + width);
}

function rowElement(index: number, avatar = true): HTMLElement {
  const widths = ROW_WIDTHS[index % ROW_WIDTHS.length];
  return el(
    'div',
    { class: 'ad-skeleton-row' },
    avatar ? block('ad-skeleton-avatar') : null,
    el('div', { class: 'ad-skeleton-row-lines' }, line(widths[0]), line(widths[1], '0.48rem'))
  );
}

/** A stack of list rows with a small thumbnail block and two text lines each. */
export function skeletonRows(count = 3, avatar = true): HTMLElement {
  return el(
    'div',
    { class: 'ad-skeleton-rows' },
    ...Array.from({ length: Math.max(1, count) }, (_, index) => rowElement(index, avatar))
  );
}

/** A small stack of text lines for inline or card loading bodies. */
export function skeletonLines(widths: string[] = ['72%', '90%', '58%']): HTMLElement {
  return el(
    'div',
    { class: 'ad-skeleton-lines' },
    ...widths.map((width) => line(width, '0.58rem'))
  );
}

/** Asset-manager cards shown while the image inventory is loading. */
export function skeletonAssetCards(count = 6): HTMLElement[] {
  return Array.from({ length: Math.max(1, count) }, () =>
    el(
      'div',
      { class: 'ad-skeleton-card ad-skeleton-asset-card' },
      block('ad-skeleton-preview-box'),
      line('56%', '0.7rem'),
      line('84%', '0.5rem'),
      line('64%', '0.5rem'),
      el('div', { class: 'ad-skeleton-actions' }, buttonBlock('4.6rem'), buttonBlock('3.8rem'))
    )
  );
}

/** Repository image library items shown while the picker is loading. */
export function skeletonLibraryItems(count = 4): HTMLElement[] {
  return Array.from({ length: Math.max(1, count) }, (_, index) =>
    el(
      'div',
      { class: 'ad-skeleton-library-item' },
      block('ad-skeleton-thumb'),
      el(
        'div',
        { class: 'ad-skeleton-row-lines' },
        line(index % 2 ? '58%' : '70%', '0.62rem'),
        line('82%', '0.48rem')
      )
    )
  );
}

function header(
  actions = true,
  options: { eyebrow?: boolean; titleWidth?: string; subLines?: number } = {}
): HTMLElement {
  const subLines = options.subLines ?? 2;
  const subWidths = ['62%', '44%', '52%'];
  return el(
    'div',
    { class: 'ad-skeleton-head' },
    el(
      'div',
      { class: 'ad-skeleton-head-text' },
      options.eyebrow ? line('14%', '0.45rem') : null,
      block('ad-skeleton-title', 'width:' + (options.titleWidth ?? '34%')),
      ...Array.from({ length: subLines }, (_, index) =>
        line(subWidths[index % subWidths.length], '0.55rem')
      )
    ),
    actions ? el('div', { class: 'ad-skeleton-actions' }, buttonBlock('5.4rem'), buttonBlock('4rem')) : null
  );
}

function tabs(count: number): HTMLElement {
  const widths = ['4.8rem', '5.8rem', '4.2rem', '5.4rem', '6.2rem', '4.6rem', '5rem'];
  return el(
    'div',
    { class: 'ad-skeleton-tabs' },
    ...Array.from({ length: count }, (_, index) =>
      block('ad-skeleton-tab', 'width:' + widths[index % widths.length])
    )
  );
}

function stats(count: number): HTMLElement {
  return el(
    'div',
    { class: 'ad-skeleton-stats' },
    ...Array.from({ length: count }, () =>
      el(
        'div',
        { class: 'ad-skeleton-stat' },
        block('ad-skeleton-stat-value'),
        line('62%', '0.5rem'),
        line('78%', '0.45rem')
      )
    )
  );
}

function panel(options: { rows?: number; avatar?: boolean; titleWidth?: string } = {}): HTMLElement {
  const rows = options.rows ?? 4;
  return el(
    'section',
    { class: 'ad-skeleton-panel' },
    el(
      'div',
      { class: 'ad-skeleton-panel-head' },
      line(options.titleWidth ?? '30%', '0.7rem'),
      line('52%', '0.5rem')
    ),
    el(
      'div',
      { class: 'ad-skeleton-panel-body' },
      ...Array.from({ length: rows }, (_, index) => rowElement(index, options.avatar ?? true))
    )
  );
}

function cardGrid(count: number): HTMLElement {
  return el(
    'div',
    { class: 'ad-skeleton-cards' },
    ...Array.from({ length: count }, () =>
      el(
        'div',
        { class: 'ad-skeleton-card' },
        line('42%', '0.7rem'),
        line('92%', '0.5rem'),
        line('78%', '0.5rem'),
        line('58%', '0.5rem'),
        el('div', { class: 'ad-skeleton-actions' }, buttonBlock('4.8rem'), buttonBlock('3.6rem'))
      )
    )
  );
}

function moduleChildren(): HTMLElement[] {
  return [
    header(true),
    tabs(4),
    el(
      'div',
      { class: 'ad-skeleton-grid cols-main-side' },
      panel({ rows: 5 }),
      el('div', { class: 'ad-skeleton-stack' }, panel({ rows: 3 }), panel({ rows: 4 }))
    ),
  ];
}

function editorBody(): HTMLElement {
  const mainWidths = ['52%', '86%', '94%', '88%', '96%', '72%', '90%', '64%', '92%'];
  const outlineWidths = [70, 84, 58, 76, 66, 88, 54];
  const inspectorWidths = [58, 78, 64, 86, 56];
  return el(
    'div',
    { class: 'ad-skeleton-editor' },
    el(
      'div',
      { class: 'ad-skeleton-editor-head' },
      el(
        'div',
        { class: 'ad-skeleton-row' },
        line('18%', '0.5rem'),
        el('span', { class: 'ad-skeleton-spacer' }),
        buttonBlock('4.2rem'),
        buttonBlock('4.8rem')
      ),
      block('ad-skeleton-title', 'width:42%'),
      el('div', { class: 'ad-skeleton-actions' }, buttonBlock('4.4rem'), buttonBlock('5rem'), buttonBlock('3.8rem'))
    ),
    el(
      'div',
      { class: 'ad-skeleton-editor-toolbar' },
      ...Array.from({ length: 10 }, () => block('ad-skeleton-tool'))
    ),
    el(
      'div',
      { class: 'ad-skeleton-editor-body' },
      el(
        'aside',
        { class: 'ad-skeleton-editor-side' },
        line('52%', '0.55rem'),
        ...outlineWidths.map((width) => line(width + '%', '0.55rem'))
      ),
      el(
        'main',
        { class: 'ad-skeleton-editor-main' },
        ...mainWidths.map((width, index) => line(width, index === 0 ? '1.3rem' : '0.65rem'))
      ),
      el(
        'aside',
        { class: 'ad-skeleton-editor-side' },
        line('48%', '0.55rem'),
        ...inspectorWidths.map((width) => line(width + '%', '0.55rem'))
      )
    )
  );
}

function variantChildren(variant: SkeletonVariant): HTMLElement[] {
  switch (variant) {
    case 'dashboard':
      return [
        header(true, { eyebrow: true, titleWidth: '44%' }),
        stats(4),
        el(
          'div',
          { class: 'ad-skeleton-grid cols-2' },
          el('div', { class: 'ad-skeleton-stack' }, panel({ rows: 5 }), panel({ rows: 3 })),
          el('div', { class: 'ad-skeleton-stack' }, panel({ rows: 3 }), panel({ rows: 4 }))
        ),
      ];
    case 'studio':
      return [
        el(
          'div',
          { class: 'ad-skeleton-studio-nav' },
          el(
            'div',
            { class: 'ad-skeleton-row' },
            line('18%', '0.55rem'),
            line('12%', '0.55rem'),
            el('span', { class: 'ad-skeleton-spacer' }),
            buttonBlock('4rem')
          ),
          tabs(7)
        ),
        el('div', { class: 'ad-skeleton-studio-content' }, ...moduleChildren()),
      ];
    case 'editor':
      return [editorBody()];
    case 'home':
      return [
        header(true, { eyebrow: true, titleWidth: '38%' }),
        el(
          'div',
          { class: 'ad-skeleton-grid cols-2' },
          panel({ rows: 4 }),
          panel({ rows: 4 })
        ),
      ];
    case 'overview':
      return [
        header(true),
        stats(4),
        el(
          'div',
          { class: 'ad-skeleton-grid cols-main-side' },
          panel({ rows: 5 }),
          el('div', { class: 'ad-skeleton-stack' }, panel({ rows: 4 }), panel({ rows: 3 }))
        ),
      ];
    case 'cards':
      return [header(true), tabs(4), cardGrid(4)];
    case 'list':
      return [el('div', { class: 'ad-skeleton-list' }, line('28%', '0.65rem'), skeletonRows(4))];
    case 'table':
      return [
        el(
          'div',
          { class: 'ad-skeleton-table' },
          el(
            'div',
            { class: 'ad-skeleton-table-row' },
            line('80%', '0.5rem'),
            line('70%', '0.5rem'),
            line('64%', '0.5rem'),
            line('50%', '0.5rem')
          ),
          ...Array.from({ length: 5 }, (_, index) =>
            el(
              'div',
              { class: 'ad-skeleton-table-row' },
              line(index % 2 ? '68%' : '82%'),
              line('76%'),
              line(index % 3 ? '58%' : '72%'),
              line('46%')
            )
          )
        ),
      ];
    case 'form':
      return [
        el(
          'div',
          { class: 'ad-skeleton-form' },
          ...Array.from({ length: 4 }, (_, index) =>
            el(
              'div',
              { class: 'ad-skeleton-field' },
              line(index % 2 ? '24%' : '32%', '0.5rem'),
              block('ad-skeleton-input')
            )
          )
        ),
      ];
    case 'preview':
      return [
        el(
          'div',
          { class: 'ad-skeleton-preview' },
          block('ad-skeleton-preview-bar'),
          ...[94, 88, 96, 76, 90, 64, 92, 70].map((width, index) =>
            line(width + '%', index === 0 ? '0.95rem' : '0.6rem')
          )
        ),
      ];
    case 'compare':
      return [
        el(
          'div',
          { class: 'ad-skeleton-grid cols-2' },
          ...Array.from({ length: 2 }, () => panel({ rows: 6 }))
        ),
      ];
    case 'inline':
      return [skeletonLines(['46%', '88%', '70%'])];
    case 'module':
    default:
      return moduleChildren();
  }
}

/**
 * Build a skeleton loading state with a status role and visually hidden loading
 * label. `variant` selects the layout that mirrors the content being loaded.
 */
export function skeletonState(options: SkeletonStateOptions = {}): HTMLElement {
  const text = options.text ?? 'Loading from GitHub…';
  const variant = options.variant ?? 'module';
  return el(
    'div',
    {
      class: 'ad-skeleton-state ad-skeleton-v-' + variant,
      'data-testid': options.testid ?? 'studio-loading',
      role: 'status',
      'aria-live': 'polite',
      'aria-label': text,
    },
    el('span', { class: 'ad-sr-only', text }),
    el('div', { class: 'ad-skeleton-body', 'aria-hidden': 'true' }, ...variantChildren(variant))
  );
}
