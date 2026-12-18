/*
 * Draft conflict comparison and resolution view.
 *
 * Renders the three-way comparison (base / local draft / latest remote), the
 * per-conflict resolution controls and the editable merged result. All async
 * work (fetching, re-validating the remote SHA, applying, clearing drafts)
 * belongs to the console shell through the handlers; this module owns the DOM
 * state and never mutates the draft or page itself.
 */
import { el } from '../editor/dom.ts';
import {
  computeLineDiff,
  resolveMergeConflicts,
  threeWayMerge,
  type DiffLine,
  type MergeConflict,
  type ThreeWayResult,
} from '../../lib/console/draft-merge.ts';
import type { LocalDraft } from '../../lib/console/drafts.ts';

export interface DraftConflictModel {
  draft: LocalDraft;
  savedAtLabel: string;
  pagePath: string;
  /** Base snapshot from draft.baseContent or the GitHub blob API; null when unavailable. */
  baseText: string | null;
  localText: string;
  remoteText: string;
  remoteSha: string;
  /** Three-way merge result; null when baseText is unavailable. */
  merge: ThreeWayResult | null;
  /** Text initially placed in the merged-result editor. */
  mergedText: string;
}

export interface DraftConflictHandlers {
  onCancel: () => void;
  onUseRemote: () => void | Promise<void>;
  onKeepLocal: () => void | Promise<void>;
  onApplyMerge: (text: string) => void | Promise<void>;
}

export interface DraftConflictView {
  body: HTMLElement;
  footer: HTMLElement;
  setModel: (model: DraftConflictModel, notice?: string) => void;
  setError: (message: string) => void;
  /** Re-sync enablement after the host finishes a busy cycle. */
  refreshControls: () => void;
  getMergedText: () => string;
}

type Choice = 'local' | 'remote';

/** Build the view model from the draft, latest remote text and base text. */
export function buildDraftConflictModel(
  draft: LocalDraft,
  remoteText: string,
  remoteSha: string,
  baseText: string | null,
  savedAtLabel: string
): DraftConflictModel {
  const localText = draft.content;
  const merge = baseText === null ? null : threeWayMerge(baseText, localText, remoteText);
  return {
    draft,
    savedAtLabel,
    pagePath: draft.path,
    baseText,
    localText,
    remoteText,
    remoteSha,
    merge,
    mergedText: merge ? merge.mergedText : localText,
  };
}

function displayLines(text: string): string[] {
  const lf = text.replace(/\r\n/g, '\n');
  if (lf === '') return [];
  const trimmed = lf.endsWith('\n') ? lf.slice(0, -1) : lf;
  return trimmed.split('\n');
}

function countDiff(rows: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.type === 'added') added += 1;
    else if (row.type === 'removed') removed += 1;
  }
  return { added, removed };
}

function diffLineRow(row: DiffLine, marker: string): HTMLElement {
  const line = el(
    'div',
    {
      class: 'ad-diff-line is-' + row.type,
      'data-diff-type': row.type,
      'data-new-line': row.otherLine === null ? null : String(row.otherLine),
      'data-old-line': row.baseLine === null ? null : String(row.baseLine),
    },
    el('span', { class: 'ad-diff-marker', 'aria-hidden': 'true', text: marker }),
    el('span', { class: 'ad-diff-text', text: row.text })
  );
  return line;
}

function contextLine(text: string): HTMLElement {
  return el(
    'div',
    { class: 'ad-diff-line is-equal', 'data-diff-type': 'equal' },
    el('span', { class: 'ad-diff-marker', 'aria-hidden': 'true', text: ' ' }),
    el('span', { class: 'ad-diff-text', text })
  );
}

interface PaneContent {
  rows: HTMLElement[];
  added: number;
  removed: number;
  total: number;
}

function paneForDiff(localText: string, remoteText: string, baseAvailable: boolean, side: 'local' | 'remote'): PaneContent {
  const rows: HTMLElement[] = [];
  let added = 0;
  let removed = 0;
  let total = 0;
  if (baseAvailable) {
    const diff = computeLineDiff(localText, remoteText);
    const counts = countDiff(diff);
    added = counts.added;
    removed = counts.removed;
    for (const row of diff) {
      total += 1;
      if (row.type === 'added') rows.push(diffLineRow(row, '+'));
      else if (row.type === 'removed') rows.push(diffLineRow(row, '-'));
      else rows.push(diffLineRow(row, ' '));
    }
    return { rows, added, removed, total };
  }
  // No common base: direct two-way diff. Local shows lines that remote does not
  // have; remote shows lines that local does not have.
  const diff = computeLineDiff(localText, remoteText);
  for (const row of diff) {
    if (side === 'local') {
      if (row.type === 'added') continue;
      total += 1;
      if (row.type === 'removed') {
        removed += 1;
        rows.push(diffLineRow(row, '-'));
      } else rows.push(diffLineRow(row, ' '));
    } else {
      if (row.type === 'removed') continue;
      total += 1;
      if (row.type === 'added') {
        added += 1;
        rows.push(diffLineRow(row, '+'));
      } else rows.push(diffLineRow(row, ' '));
    }
  }
  return { rows, added, removed, total };
}

function linesBlock(lines: string[], emptyLabel: string): HTMLElement {
  if (!lines.length) return el('p', { class: 'ad-conflict-empty', text: emptyLabel });
  return el(
    'pre',
    { class: 'ad-conflict-pre' },
    ...lines.map((line) =>
      el(
        'div',
        { class: 'ad-diff-line is-equal' },
        el('span', { class: 'ad-diff-marker', 'aria-hidden': 'true', text: ' ' }),
        el('span', { class: 'ad-diff-text', text: line })
      )
    )
  );
}

export function createDraftConflictView(
  initialModel: DraftConflictModel,
  handlers: DraftConflictHandlers
): DraftConflictView {
  let model = initialModel;
  let choices: Record<number, Choice> = {};
  let mergedText = initialModel.mergedText;
  let activeTab: 'compare' | 'merge' = 'compare';

  const errorNode = el('p', { class: 'ad-error ad-conflict-error', 'data-testid': 'conflict-error', role: 'alert' });
  errorNode.hidden = true;
  const noticeNode = el('p', {
    class: 'ad-conflict-notice',
    'data-testid': 'conflict-notice',
    role: 'status',
  });
  noticeNode.hidden = true;

  const summaryNode = el('div', { class: 'ad-conflict-summary', 'data-testid': 'conflict-summary', role: 'status' });
  const tablist = el('div', {
    class: 'ad-segment ad-segment-small ad-conflict-tabs',
    role: 'tablist',
    'aria-label': 'Conflict resolution view',
  });
  const compareTab = el('button', {
    type: 'button',
    class: 'ad-seg',
    id: 'ad-conflict-tab-compare',
    role: 'tab',
    text: 'Compare changes',
    'aria-controls': 'ad-conflict-panel-compare',
    'data-testid': 'conflict-tab-compare',
  });
  const mergeTab = el('button', {
    type: 'button',
    class: 'ad-seg',
    id: 'ad-conflict-tab-merge',
    role: 'tab',
    text: 'Merge & resolve',
    'aria-controls': 'ad-conflict-panel-merge',
    'data-testid': 'conflict-tab-merge',
  });
  tablist.append(compareTab, mergeTab);

  const comparePanel = el('section', {
    class: 'ad-conflict-panel',
    id: 'ad-conflict-panel-compare',
    role: 'tabpanel',
    'aria-labelledby': 'ad-conflict-tab-compare',
    'data-testid': 'conflict-compare-panel',
  });
  const mergePanel = el('section', {
    class: 'ad-conflict-panel',
    id: 'ad-conflict-panel-merge',
    role: 'tabpanel',
    'aria-labelledby': 'ad-conflict-tab-merge',
    'data-testid': 'conflict-merge-panel',
  });
  mergePanel.hidden = true;

  const body = el(
    'div',
    { class: 'ad-conflict', 'data-testid': 'draft-conflict' },
    errorNode,
    noticeNode,
    summaryNode,
    tablist,
    comparePanel,
    mergePanel
  );

  const cancelButton = el('button', {
    type: 'button',
    class: 'ad-btn ghost',
    text: 'Cancel',
    'data-testid': 'conflict-cancel',
  });
  const useRemoteButton = el('button', {
    type: 'button',
    class: 'ad-btn ghost',
    text: 'Use remote version',
    title: 'Discard the local draft from this browser and use the latest GitHub version. Nothing on GitHub changes.',
    'data-testid': 'conflict-use-remote',
  });
  const keepLocalButton = el('button', {
    type: 'button',
    class: 'ad-btn ghost',
    text: 'Keep local version',
    title: 'Use the local draft as-is over the latest GitHub version. Committing will overwrite the remote changes.',
    'data-testid': 'conflict-keep-local',
  });
  const applyButton = el('button', {
    type: 'button',
    class: 'ad-btn primary',
    text: 'Apply merged result',
    'data-testid': 'conflict-apply-merge',
  });
  const footer = el(
    'div',
    { class: 'ad-row ad-conflict-actions' },
    cancelButton,
    el('span', { class: 'ad-spacer' }),
    useRemoteButton,
    keepLocalButton,
    applyButton
  );
  footer.style.width = '100%';

  const counts: Record<string, HTMLElement> = {};
  let textarea: HTMLTextAreaElement | null = null;
  let applyReason = '';

  const updateApplyState = (): void => {
    let enabled = true;
    let reason = '';
    let label = 'Apply merged result';
    if (!model.merge) {
      enabled = true;
      label = 'Apply manual merge';
      reason = 'Edit the merged result, or choose Keep local version / Use remote version.';
    } else if (model.merge.conflicts.length > 0) {
      const unresolved = getUnresolvedIds();
      enabled = unresolved.length === 0;
      label = 'Apply resolved merge';
      reason = unresolved.length
        ? pluralLabel(unresolved.length) + ' still need a choice (Keep local or Keep remote).'
        : 'Apply the merged result to the editor. Nothing is committed until Save.';
    } else {
      enabled = true;
      reason = 'No overlapping edits; the compatible changes are merged automatically.';
    }
    applyButton.disabled = !enabled;
    applyButton.textContent = label;
    applyButton.title = reason;
    applyReason = reason;
  };

  function getUnresolvedIds(): number[] {
    if (!model.merge) return [];
    return model.merge.conflicts.filter((conflict) => !choices[conflict.id]).map((conflict) => conflict.id);
  }

  function pluralLabel(count: number): string {
    return count + (count === 1 ? ' conflicting section' : ' conflicting sections');
  }

  const switchTab = (tab: 'compare' | 'merge'): void => {
    activeTab = tab;
    const compareActive = tab === 'compare';
    comparePanel.hidden = !compareActive;
    mergePanel.hidden = compareActive;
    compareTab.classList.toggle('is-active', compareActive);
    mergeTab.classList.toggle('is-active', !compareActive);
    compareTab.setAttribute('aria-selected', compareActive ? 'true' : 'false');
    mergeTab.setAttribute('aria-selected', compareActive ? 'false' : 'true');
    compareTab.tabIndex = compareActive ? 0 : -1;
    mergeTab.tabIndex = compareActive ? -1 : 0;
  };
  compareTab.addEventListener('click', () => switchTab('compare'));
  mergeTab.addEventListener('click', () => switchTab('merge'));
  tablist.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      const next = activeTab === 'compare' ? 'merge' : 'compare';
      switchTab(next);
      (next === 'compare' ? compareTab : mergeTab).focus();
    }
  });

  const renderSummary = (): void => {
    const merge = model.merge;
    const pending = model.draft.pending.length;
    let pillTone = 'is-warning';
    let pillText = 'Remote changed';
    let headline = 'Local draft vs latest GitHub version';
    if (!merge) {
      pillTone = 'is-warning';
      pillText = 'Base unavailable';
      headline = 'Manual comparison required';
    } else if (merge.conflicts.length > 0) {
      pillTone = 'is-error';
      pillText = merge.conflicts.length + ' conflict' + (merge.conflicts.length === 1 ? '' : 's');
      headline = 'Overlapping changes need your decision';
    } else {
      pillTone = 'is-ok';
      pillText = 'No conflicts';
      headline = 'Compatible changes can be merged automatically';
    }
    summaryNode.replaceChildren(
      el(
        'div',
        { class: 'ad-conflict-summary-row' },
        el('span', { class: 'ad-pill ' + pillTone, text: pillText, 'data-testid': 'conflict-status-pill' }),
        el('strong', { text: headline }),
        el('span', { class: 'ad-conflict-meta', text: 'Base ' + shortSha(model.draft.baseSha) }),
        el('span', { class: 'ad-conflict-meta', text: 'Local draft ' + model.savedAtLabel }),
        el('span', { class: 'ad-conflict-meta', text: 'Latest remote ' + shortSha(model.remoteSha) }),
        pending ? el('span', { class: 'ad-pill is-image', text: stagedImagesLabel(pending) }) : null
      ),
      el('p', {
        class: 'ad-conflict-hint',
        text: merge
          ? 'Changes were compared against the original base (' +
            (model.draft.baseSha ? model.draft.baseSha.slice(0, 7) : 'new page') +
            '). Local and remote edits in different sections merge automatically; edits to the same section need an explicit choice.'
          : 'The original base content for this older draft could not be loaded from GitHub, so automatic three-way merge is unavailable. Compare the local draft with the latest remote version and edit the merged result manually, or choose one full version.',
      })
    );
  };

  const renderCompare = (): void => {
    const baseAvailable = model.baseText !== null;
    // With a base: diff base -> local and base -> remote. Without a base: the
    // local and remote panes split one direct two-way diff between them.
    const localContent = baseAvailable
      ? paneForDiff(model.baseText as string, model.localText, true, 'local')
      : paneForDiff(model.localText, model.remoteText, false, 'local');
    const remoteContent = baseAvailable
      ? paneForDiff(model.baseText as string, model.remoteText, true, 'remote')
      : paneForDiff(model.localText, model.remoteText, false, 'remote');

    const baseRows: HTMLElement[] = [];
    if (model.baseText !== null) {
      const baseLines = displayLines(model.baseText);
      if (baseLines.length) for (const line of baseLines) baseRows.push(contextLine(line));
      else baseRows.push(el('p', { class: 'ad-conflict-empty', text: '(empty file)' }));
    } else {
      baseRows.push(
        el('p', {
          class: 'ad-conflict-empty',
          text: 'Original base content is unavailable for this older draft. Automatic merging is disabled.',
        })
      );
    }

    const makePane = (
      id: 'base' | 'local' | 'remote',
      title: string,
      subtitle: string,
      rows: HTMLElement[],
      added: number,
      removed: number,
      delta: string
    ): HTMLElement => {
      const code = el('div', { class: 'ad-diff-code', role: 'group', 'aria-label': title + ' content' });
      if (rows.length) for (const row of rows) code.append(row);
      else code.append(el('p', { class: 'ad-conflict-empty', text: '(empty file)' }));
      return el(
        'div',
        { class: 'ad-compare-pane', 'data-testid': 'conflict-pane-' + id, 'data-pane': id },
        el(
          'div',
          { class: 'ad-compare-head' },
          el('h3', { class: 'ad-compare-title', text: title }),
          el('span', { class: 'ad-compare-delta', text: delta })
        ),
        el('p', { class: 'ad-compare-sub', text: subtitle }),
        code
      );
    };

    const localCounts = localContent;
    const remoteCounts = remoteContent;
    comparePanel.replaceChildren(
      el('p', {
        class: 'ad-conflict-hint',
        text: baseAvailable
          ? 'Local and remote columns show changes against the original base: + added lines, − removed lines, unmarked lines unchanged.'
          : 'Base is unavailable: local and remote columns show a direct two-way comparison. Lines only on one side are marked + or −.',
      }),
      el(
        'div',
        { class: 'ad-compare-grid', 'data-testid': 'conflict-compare-grid' },
        makePane(
          'base',
          'Original base',
          model.draft.baseSha ? 'Remote version the draft started from' : 'Empty file (new page draft)',
          baseRows,
          0,
          0,
          baseAvailable ? displayLines(model.baseText as string).length + ' lines' : 'unavailable'
        ),
        makePane(
          'local',
          'Local draft',
          'Saved in this browser ' + model.savedAtLabel,
          localContent.rows,
          localCounts.added,
          localCounts.removed,
          '+' + localCounts.added + ' −' + localCounts.removed
        ),
        makePane(
          'remote',
          'Latest remote',
          'Current GitHub version ' + shortSha(model.remoteSha),
          remoteContent.rows,
          remoteCounts.added,
          remoteCounts.removed,
          '+' + remoteCounts.added + ' −' + remoteCounts.removed
        )
      ),
      el(
        'p',
        { class: 'ad-compare-legend' },
        el('span', { class: 'ad-legend-item is-added', text: '+ added' }),
        el('span', { class: 'ad-legend-item is-removed', text: '− removed' }),
        el('span', { class: 'ad-legend-item is-equal', text: 'unchanged' })
      )
    );
  };

  const renderMergeCard = (conflict: MergeConflict, index: number, total: number): HTMLElement => {
    const choice = choices[conflict.id];
    const card = el('article', {
      class: 'ad-conflict-section' + (choice ? ' is-resolved' : ''),
      'data-conflict-id': String(conflict.id),
      'data-choice': choice ?? null,
      'data-testid': 'conflict-section',
    });
    const status = el('span', {
      class: 'ad-pill ' + (choice === 'local' ? 'is-ok' : choice === 'remote' ? 'is-warning' : 'is-error'),
      'data-testid': 'conflict-section-status',
      text: choice === 'local' ? 'Keeping local' : choice === 'remote' ? 'Keeping remote' : 'Unresolved',
    });
    const keepLocal = el('button', {
      type: 'button',
      class: 'ad-btn small' + (choice === 'local' ? ' primary' : ' ghost'),
      text: 'Keep local',
      'aria-pressed': choice === 'local' ? 'true' : 'false',
      'data-testid': 'conflict-keep-local-' + conflict.id,
    });
    const keepRemote = el('button', {
      type: 'button',
      class: 'ad-btn small' + (choice === 'remote' ? ' primary' : ' ghost'),
      text: 'Keep remote',
      'aria-pressed': choice === 'remote' ? 'true' : 'false',
      'data-testid': 'conflict-keep-remote-' + conflict.id,
    });
    const choose = (picked: Choice): void => {
      choices = { ...choices, [conflict.id]: picked };
      applyChoicesToTextarea();
      renderMergePanel();
    };
    keepLocal.addEventListener('click', () => choose('local'));
    keepRemote.addEventListener('click', () => choose('remote'));
    card.append(
      el(
        'header',
        { class: 'ad-conflict-section-head' },
        el('strong', { text: 'Conflict ' + (index + 1) + ' of ' + total }),
        status,
        el('span', { class: 'ad-spacer' }),
        keepLocal,
        keepRemote
      ),
      el(
        'div',
        { class: 'ad-conflict-columns' },
        el(
          'div',
          { class: 'ad-conflict-side is-local' },
          el('h4', { text: 'Local draft' }),
          linesBlock(conflict.localLines, '(no lines)')
        ),
        el(
          'div',
          { class: 'ad-conflict-side is-remote' },
          el('h4', { text: 'Latest remote' }),
          linesBlock(conflict.remoteLines, '(no lines)')
        )
      )
    );
    if (conflict.baseLines.length) {
      card.append(
        el(
          'details',
          { class: 'ad-conflict-base' },
          el('summary', { text: 'Original base lines (' + conflict.baseLines.length + ')' }),
          linesBlock(conflict.baseLines, '(no lines)')
        )
      );
    }
    return card;
  };

  function applyChoicesToTextarea(): void {
    if (!model.merge) return;
    const resolved = resolveMergeConflicts(model.merge, choices);
    mergedText = resolved.text;
    if (textarea) textarea.value = mergedText;
  }

  function renderMergePanel(): void {
    const merge = model.merge;
    const notices: HTMLElement[] = [];
    if (!merge) {
      notices.push(
        el('div', {
          class: 'ad-conflict-callout is-warn',
          'data-testid': 'conflict-no-base-note',
          text: 'Automatic merge is unavailable because the original base could not be loaded. Edit the merged result manually below, or use Keep local version / Use remote version from the footer.',
        })
      );
    } else if (merge.conflicts.length === 0) {
      notices.push(
        el(
          'div',
          { class: 'ad-conflict-callout is-ok', 'data-testid': 'conflict-clean-note', role: 'status' },
          el('strong', { text: 'No overlapping edits. ' }),
          el('span', {
            text:
              'Local (' +
              merge.localChanges +
              ' change' +
              (merge.localChanges === 1 ? '' : 's') +
              ') and remote (' +
              merge.remoteChanges +
              ' change' +
              (merge.remoteChanges === 1 ? '' : 's') +
              ') edits are compatible and have been merged below.',
          })
        )
      );
    } else {
      const unresolved = getUnresolvedIds().length;
      notices.push(
        el(
          'div',
          { class: 'ad-conflict-callout is-warn', role: 'status' },
          el('strong', { text: merge.conflicts.length + ' conflicting section' + (merge.conflicts.length === 1 ? '' : 's') + '. ' }),
          el('span', {
            'data-testid': 'conflict-resolved-count',
            text:
              unresolved === 0
                ? 'All conflicts resolved. Review the merged result below and apply.'
                : unresolved + ' of ' + merge.conflicts.length + ' still unresolved — choose Keep local or Keep remote for each section.',
          })
        )
      );
      const cards = merge.conflicts.map((conflict, index) =>
        renderMergeCard(conflict, index, merge.conflicts.length)
      );
      notices.push(el('div', { class: 'ad-conflict-sections', 'data-testid': 'conflict-sections' }, ...cards));
    }

    textarea = el('textarea', {
      class: 'ad-textarea ad-merge-textarea',
      rows: 10,
      spellcheck: 'false',
      'aria-label': 'Merged result source',
      'data-testid': 'merge-result-textarea',
    });
    textarea.value = mergedText;
    textarea.addEventListener('input', () => {
      if (!textarea) return;
      mergedText = textarea.value;
    });
    notices.push(
      el(
        'label',
        { class: 'ad-field ad-merge-field' },
        el('span', { text: 'Merged result (editable)' }),
        textarea
      ),
      el('p', {
        class: 'ad-conflict-hint',
        text:
          merge && merge.conflicts.length > 0 && getUnresolvedIds().length > 0
            ? 'Unresolved sections remain as conflict markers in the text above and cannot be applied until every section has a choice. You can fine-tune the text after choosing.'
            : 'This result only fills the editor and saves a local draft; nothing is committed until you use Save. The merged result is validated before applying.',
      })
    );
    mergePanel.replaceChildren(...notices);
    updateApplyState();
  }

  const renderFooterState = (): void => {
    const pending = model.draft.pending.length;
    useRemoteButton.title =
      'Discard the local draft' +
      (pending ? ' and ' + stagedImagesLabel(pending) : '') +
      ' from this browser and use the latest GitHub version. Nothing on GitHub changes.';
    keepLocalButton.textContent = 'Keep local version';
    keepLocalButton.title =
      'Apply the local draft as-is over the latest GitHub version' +
      (pending ? ' (its staged images are kept)' : '') +
      '. Committing will overwrite the remote changes.';
    updateApplyState();
  };

  const renderAll = (): void => {
    renderSummary();
    renderCompare();
    renderMergePanel();
    renderFooterState();
    switchTab(activeTab);
  };

  cancelButton.addEventListener('click', () => handlers.onCancel());
  useRemoteButton.addEventListener('click', () => {
    void handlers.onUseRemote();
  });
  keepLocalButton.addEventListener('click', () => {
    void handlers.onKeepLocal();
  });
  applyButton.addEventListener('click', () => {
    if (applyButton.disabled) return;
    void handlers.onApplyMerge(mergedText);
  });

  renderAll();

  return {
    body,
    footer,
    setModel(next, notice) {
      model = next;
      choices = {};
      mergedText = next.mergedText;
      errorNode.hidden = true;
      errorNode.textContent = '';
      noticeNode.hidden = !notice;
      noticeNode.textContent = notice ?? '';
      renderAll();
    },
    setError(message) {
      errorNode.textContent = message;
      errorNode.hidden = !message;
      if (message) errorNode.scrollIntoView({ block: 'nearest' });
    },
    refreshControls() {
      updateApplyState();
    },
    getMergedText() {
      return mergedText;
    },
  };
}

function shortSha(sha: string | null): string {
  if (!sha) return 'new page';
  return sha.slice(0, 7);
}

function stagedImagesLabel(count: number): string {
  return count + ' staged image' + (count === 1 ? '' : 's');
}
