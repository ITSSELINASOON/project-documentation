/*
 * Document outline panel controller.
 *
 * Renders a collapsible heading tree from collectOutlineHeadings(), highlights
 * the heading containing the cursor, and calls back with the selected heading
 * (the console scrolls the visual editor or source editor to it). Rebuilt on a
 * debounce whenever headings change; handles duplicate titles and inserted or
 * removed headings because selection is always by heading index/position.
 */
import { el } from '../editor/dom.ts';
import type { OutlineHeading } from '../../lib/editor/document-stats.ts';

export interface OutlineHandlers {
  onSelect: (heading: OutlineHeading) => void;
}

export interface OutlineController {
  element: HTMLElement;
  update: (headings: OutlineHeading[], activeIndex: number | null) => void;
  destroy: () => void;
}

interface OutlineNode {
  heading: OutlineHeading;
  parentIndex: number | null;
  children: OutlineNode[];
}

let outlineInstance = 0;

function buildTree(headings: OutlineHeading[]): OutlineNode[] {
  const roots: OutlineNode[] = [];
  const stack: OutlineNode[] = [];
  for (const heading of headings) {
    while (stack.length && stack[stack.length - 1].heading.level >= heading.level) stack.pop();
    const parentIndex = stack.length ? stack[stack.length - 1].heading.index : null;
    const node: OutlineNode = { heading, parentIndex, children: [] };
    if (stack.length) stack[stack.length - 1].children.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}

export function createOutline(handlers: OutlineHandlers): OutlineController {
  const element = el('div', { class: 'ad-outline', 'data-testid': 'outline-list' });
  const collapsed = new Set<number>();
  const instance = ++outlineInstance;
  let lastSignature = '';
  let headingsNow: OutlineHeading[] = [];
  let activeNow: number | null = null;
  let pendingFocus: { testid: string; headingIndex: string | null } | null = null;

  const render = (headings: OutlineHeading[], activeIndex: number | null): void => {
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && element.contains(activeEl)) {
      const testid = activeEl.getAttribute('data-testid');
      if (testid) {
        pendingFocus = {
          testid,
          headingIndex: activeEl.closest('.ad-outline-row')?.getAttribute('data-heading-index') ?? null,
        };
      }
    }
    const tree = buildTree(headings);
    const parents = new Map<number, number | null>();
    const visitParents = (nodes: OutlineNode[]): void => {
      for (const node of nodes) {
        parents.set(node.heading.index, node.parentIndex);
        visitParents(node.children);
      }
    };
    visitParents(tree);
    // Reveal the active heading even when an ancestor group was collapsed.
    if (activeIndex !== null) {
      let parent = parents.get(activeIndex) ?? null;
      while (parent !== null) {
        collapsed.delete(parent);
        parent = parents.get(parent) ?? null;
      }
    }

    element.replaceChildren();
    if (!headings.length) {
      pendingFocus = null;
      element.append(
        el('p', {
          class: 'ad-outline-empty',
          'data-testid': 'outline-empty',
          text: 'No headings yet. Add a Heading 1–6 block and the outline will build itself.',
        })
      );
      return;
    }

    const renderNodes = (nodes: OutlineNode[], depth: number, parent: HTMLElement): void => {
      for (const node of nodes) {
        const heading = node.heading;
        const isCollapsed = collapsed.has(heading.index);
        const hasChildren = node.children.length > 0;
        const childrenId = 'ad-outline-' + instance + '-children-' + heading.index;
        const row = el('div', {
          class: 'ad-outline-row' + (heading.index === activeIndex ? ' is-active' : ''),
          style: '--ad-outline-depth:' + depth,
          'data-heading-index': heading.index,
        });
        if (hasChildren) {
          const toggle = el('button', {
            type: 'button',
            class: 'ad-outline-toggle',
            'aria-expanded': isCollapsed ? 'false' : 'true',
            'aria-controls': isCollapsed ? null : childrenId,
            'aria-label': (isCollapsed ? 'Expand' : 'Collapse') + ' section ' + heading.text,
            title: (isCollapsed ? 'Expand' : 'Collapse') + ' section',
            'data-testid': 'outline-toggle',
            text: isCollapsed ? '▸' : '▾',
          });
          toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            pendingFocus = { testid: 'outline-toggle', headingIndex: String(heading.index) };
            if (collapsed.has(heading.index)) collapsed.delete(heading.index);
            else collapsed.add(heading.index);
            render(headingsNow, activeNow);
          });
          row.append(toggle);
        } else {
          row.append(el('span', { class: 'ad-outline-toggle-spacer', 'aria-hidden': 'true' }));
        }
        const link = el('button', {
          type: 'button',
          class: 'ad-outline-link',
          title: 'Go to “' + heading.text + '” (heading level ' + heading.level + ')',
          'data-testid': 'outline-item',
          'data-heading-index': heading.index,
          'data-level': heading.level,
          'aria-current': heading.index === activeIndex ? 'location' : null,
        });
        link.append(
          el('span', { class: 'ad-outline-level', text: 'H' + heading.level, 'aria-hidden': 'true' }),
          el('span', { class: 'ad-outline-text', text: heading.text })
        );
        link.addEventListener('click', () => handlers.onSelect(heading));
        row.append(link);
        parent.append(row);
        if (hasChildren && !isCollapsed) {
          const childWrap = el('div', { class: 'ad-outline-children', id: childrenId });
          parent.append(childWrap);
          renderNodes(node.children, depth + 1, childWrap);
        }
      }
    };
    renderNodes(tree, 0, element);
    if (pendingFocus) {
      const target = pendingFocus;
      pendingFocus = null;
      const row =
        target.headingIndex === null
          ? null
          : element.querySelector<HTMLElement>('.ad-outline-row[data-heading-index="' + target.headingIndex + '"]');
      const control = (row ?? element).querySelector<HTMLElement>('[data-testid="' + target.testid + '"]');
      control?.focus();
    }
  };

  return {
    element,
    update(headings, activeIndex) {
      headingsNow = headings;
      activeNow = activeIndex;
      const signature =
        headings.map((heading) => heading.index + ':' + heading.level + ':' + heading.text).join('|') +
        '#' +
        String(activeIndex) +
        '#' +
        [...collapsed].join(',');
      if (signature === lastSignature) return;
      lastSignature = signature;
      render(headings, activeIndex);
    },
    destroy() {
      element.remove();
    },
  };
}
