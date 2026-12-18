/*
 * Document inspector: live statistics, validation, local-draft state and the
 * frontmatter editor (form + direct YAML modes).
 *
 * Keeps its own form/YAML buffers so switching between the two modes never
 * drops typed values, and applies edits through callbacks owned by the console
 * shell (which owns page meta, snapshot, dirty state and draft persistence).
 */
import { el, selectInput, textInput } from '../editor/dom.ts';
import { applyMeta, parseFrontmatter, readMeta, validateFrontmatterText } from '../../lib/editor/frontmatter.ts';
import type { PageMeta } from '../../lib/editor/types.ts';
import type { DocumentStats } from '../../lib/editor/document-stats.ts';
import type { Issue } from '../../lib/editor/validation.ts';

const KNOWN_META_KEYS = new Set(['title', 'description', 'sidebar', 'template', 'hero']);

export interface FrontmatterState {
  frontmatter: string;
  snapshotMeta: PageMeta;
  meta: PageMeta;
}

export interface InspectorHandlers {
  getFrontmatterState: () => FrontmatterState;
  onApplyMeta: (next: PageMeta) => void;
  /** Validate/apply raw YAML frontmatter; throws an Error with a message on failure. */
  onApplyYaml: (frontmatter: string) => PageMeta;
  onDiscardDraft: () => void;
  onSaveDraft: () => void;
}

export interface InspectorAnalysis {
  stats: DocumentStats;
  issues: Issue[];
  draft: { label: string; tone: 'idle' | 'ok' | 'warn' | 'err'; exists: boolean; detail: string };
}

export interface InspectorController {
  element: HTMLElement;
  syncMeta: (meta: PageMeta) => void;
  syncFromPage: (meta: PageMeta) => void;
  setAnalysis: (analysis: InspectorAnalysis) => void;
  focusTitle: () => void;
  destroy: () => void;
}

type MetaMode = 'form' | 'yaml';

function normaliseMeta(raw: PageMeta): PageMeta {
  return {
    title: raw.title,
    description: raw.description,
    sidebarLabel: raw.sidebarLabel,
    sidebarOrder: raw.sidebarOrder,
    sidebarHidden: raw.sidebarHidden,
    template: raw.template,
    heroTitle: raw.heroTitle,
    heroTagline: raw.heroTagline,
    heroImage: raw.heroImage,
    hasHero: raw.hasHero,
  };
}

let inspectorInstance = 0;

export function createInspector(initialMeta: PageMeta, handlers: InspectorHandlers): InspectorController {
  let mode: MetaMode = 'form';
  let formMeta: PageMeta = normaliseMeta(initialMeta);
  let invalidControl: HTMLElement | null = null;
  const formErrorId = 'ad-metadata-error-' + String(++inspectorInstance);

  /* ------------------------------------------------------------- analysis */
  const statValues: Record<string, HTMLElement> = {};
  const statGrid = el('div', { class: 'ad-inspector-stats' });
  const statSpecs: Array<[string, string]> = [
    ['stat-words', 'Words'],
    ['stat-characters', 'Characters'],
    ['stat-paragraphs', 'Paragraphs'],
    ['stat-headings', 'Headings'],
    ['stat-images', 'Images'],
    ['stat-code', 'Code blocks'],
    ['stat-tables', 'Tables'],
    ['stat-reading', 'Read time'],
  ];
  for (const [testid, label] of statSpecs) {
    const value = el('strong', { class: 'ad-stat-value', 'data-testid': testid, text: '0' });
    statValues[testid] = value;
    statGrid.append(el('div', { class: 'ad-stat' }, value, el('span', { class: 'ad-stat-label', text: label })));
  }
  const statsSection = el(
    'section',
    { class: 'ad-inspector-section', 'data-testid': 'inspector-stats' },
    el('h3', { class: 'ad-inspector-heading', text: 'Document' }),
    statGrid
  );

  /* ----------------------------------------------------------- validation */
  const validationSummary = el('p', {
    class: 'ad-inspector-summary',
    'data-testid': 'validation-summary',
    role: 'status',
    'aria-live': 'polite',
    text: 'No issues detected.',
  });
  const validationList = el('ul', { class: 'ad-validation-list', 'data-testid': 'validation-list' });
  const validationSection = el(
    'section',
    { class: 'ad-inspector-section', 'data-testid': 'inspector-validation' },
    el('h3', { class: 'ad-inspector-heading', text: 'Validation' }),
    validationSummary,
    validationList
  );

  /* --------------------------------------------------------------- drafts */
  const draftState = el('p', {
    class: 'ad-inspector-draft-state',
    'data-testid': 'inspector-draft-state',
    role: 'status',
    'aria-live': 'polite',
    text: 'Saved to GitHub; no local draft.',
  });
  const draftDetail = el('p', { class: 'ad-inspector-note', 'data-testid': 'inspector-draft-detail' });
  const draftSave = el('button', {
    type: 'button',
    class: 'ad-btn ghost small',
    text: 'Save local draft',
    title: 'Write the current source and staged images to browser storage',
    'data-testid': 'draft-save-now',
  });
  const draftDiscard = el('button', {
    type: 'button',
    class: 'ad-btn ghost small danger',
    text: 'Discard local changes…',
    title: 'Discard the local draft and reopen the latest committed file',
    'data-testid': 'inspector-discard-draft',
  });
  draftSave.addEventListener('click', () => handlers.onSaveDraft());
  draftDiscard.addEventListener('click', () => handlers.onDiscardDraft());
  const draftSection = el(
    'section',
    { class: 'ad-inspector-section', 'data-testid': 'inspector-draft' },
    el('h3', { class: 'ad-inspector-heading', text: 'Local draft' }),
    draftState,
    draftDetail,
    el('div', { class: 'ad-inspector-actions' }, draftSave, draftDiscard)
  );

  /* ----------------------------------------------------------- frontmatter */
  const modeSegment = el('div', { class: 'ad-segment ad-segment-small', role: 'group', 'aria-label': 'Frontmatter editing mode' });
  const modeFormButton = el('button', {
    type: 'button',
    class: 'ad-seg is-active',
    text: 'Form',
    'aria-pressed': 'true',
    'data-testid': 'frontmatter-mode-form',
  });
  const modeYamlButton = el('button', {
    type: 'button',
    class: 'ad-seg',
    text: 'YAML',
    'aria-pressed': 'false',
    'data-testid': 'frontmatter-mode-yaml',
  });
  modeSegment.append(modeFormButton, modeYamlButton);

  const title = textInput({ value: formMeta.title, testid: 'metadata-title', label: 'Title' });
  const description = el('textarea', {
    class: 'ad-textarea',
    rows: 3,
    'data-testid': 'metadata-description',
    'aria-label': 'Description',
    placeholder: 'One sentence shown in search results.',
  });
  description.value = formMeta.description;
  const sidebarLabel = textInput({
    value: formMeta.sidebarLabel,
    placeholder: 'Defaults to the title',
    testid: 'metadata-sidebar-label',
    label: 'Sidebar label',
  });
  sidebarLabel.value = formMeta.sidebarLabel;
  const sidebarOrder = el('input', {
    class: 'ad-input',
    type: 'number',
    min: '0',
    step: '1',
    value: formMeta.sidebarOrder === null ? '' : String(formMeta.sidebarOrder),
    placeholder: 'Auto',
    'data-testid': 'metadata-sidebar-order',
    'aria-label': 'Sidebar order',
  });
  const sidebarHidden = el('input', { type: 'checkbox', 'data-testid': 'metadata-sidebar-hidden' });
  sidebarHidden.checked = formMeta.sidebarHidden;
  const template = selectInput(
    [
      ['', 'Standard page'],
      ['splash', 'Splash / landing'],
    ],
    { testid: 'metadata-template', label: 'Template', class: 'ad-select' }
  );
  template.value = formMeta.template === 'splash' ? 'splash' : '';
  const heroTitle = textInput({ value: formMeta.heroTitle, testid: 'metadata-hero-title', label: 'Hero title' });
  const heroTagline = textInput({ value: formMeta.heroTagline, testid: 'metadata-hero-tagline', label: 'Hero tagline' });
  const heroImage = textInput({
    value: formMeta.heroImage,
    placeholder: './images/hero.png or ../../../assets/hero.svg',
    testid: 'metadata-hero-image',
    label: 'Hero image path',
  });
  const preservedList = el('ul', { class: 'ad-preserved', 'data-testid': 'preserved-frontmatter' });
  const formError = el('p', { class: 'ad-error', id: formErrorId, 'data-testid': 'metadata-error', role: 'alert' });
  const yamlInput = el('textarea', {
    class: 'ad-textarea ad-yaml-textarea',
    rows: 14,
    spellcheck: 'false',
    'aria-label': 'Frontmatter YAML source',
    'data-testid': 'frontmatter-yaml',
  });
  const yamlHint = el('p', {
    class: 'ad-hint',
    text: 'Direct YAML editing: keys, nested objects, arrays and unknown fields are applied exactly as typed. Only the frontmatter changes; the body stays untouched.',
  });

  const formPanel = el(
    'div',
    { class: 'ad-inspector-form', 'data-testid': 'metadata-panel' },
    el('label', { class: 'ad-field' }, el('span', { text: 'Title' }), title),
    el('label', { class: 'ad-field' }, el('span', { text: 'Description' }), description),
    el('div', { class: 'ad-fields ad-inspector-fields' },
      el('label', { class: 'ad-field' }, el('span', { text: 'Sidebar label' }), sidebarLabel),
      el('label', { class: 'ad-field' }, el('span', { text: 'Order' }), sidebarOrder)
    ),
    el('label', { class: 'ad-check' }, sidebarHidden, el('span', { text: 'Hide from the sidebar' })),
    el('label', { class: 'ad-field' }, el('span', { text: 'Template' }), template),
    el('h4', { class: 'ad-inspector-subheading', text: 'Splash hero' }),
    el('label', { class: 'ad-field' }, el('span', { text: 'Hero title' }), heroTitle),
    el('label', { class: 'ad-field' }, el('span', { text: 'Tagline' }), heroTagline),
    el('label', { class: 'ad-field' }, el('span', { text: 'Hero image' }), heroImage),
    el(
      'div',
      { class: 'ad-inspector-preserved' },
      el('h4', { class: 'ad-inspector-subheading', text: 'Preserved frontmatter keys' }),
      el('p', {
        class: 'ad-inspector-note',
        text: 'Keys not shown in the form are kept verbatim when you apply the form. Edit them directly in YAML mode.',
      }),
      preservedList
    )
  );
  const yamlPanel = el('div', { class: 'ad-inspector-yaml', 'data-testid': 'frontmatter-yaml-panel', hidden: true }, yamlHint, yamlInput);

  const applyButton = el('button', {
    type: 'button',
    class: 'ad-btn primary small',
    text: 'Apply details',
    'data-testid': 'metadata-apply',
  });
  const frontmatterSection = el(
    'section',
    { class: 'ad-inspector-section', 'data-testid': 'inspector-frontmatter' },
    el(
      'div',
      { class: 'ad-inspector-section-head' },
      el('h3', { class: 'ad-inspector-heading', text: 'Frontmatter' }),
      modeSegment
    ),
    formPanel,
    yamlPanel,
    formError,
    el('div', { class: 'ad-inspector-apply-row' }, applyButton)
  );

  const element = el(
    'div',
    { class: 'ad-inspector-content', 'data-testid': 'inspector' },
    statsSection,
    validationSection,
    draftSection,
    frontmatterSection
  );

  /* --------------------------------------------------------------- helpers */
  const showError = (message: string, control?: HTMLElement | null): void => {
    if (invalidControl && (invalidControl !== control || !message)) {
      invalidControl.removeAttribute('aria-invalid');
      invalidControl.removeAttribute('aria-describedby');
    }
    invalidControl = message && control ? control : null;
    if (invalidControl) {
      invalidControl.setAttribute('aria-invalid', 'true');
      invalidControl.setAttribute('aria-describedby', formErrorId);
    }
    formError.textContent = message;
    formError.hidden = !message;
  };

  const fillForm = (meta: PageMeta): void => {
    const safe = normaliseMeta(meta);
    formMeta = safe;
    title.value = safe.title;
    description.value = safe.description;
    sidebarLabel.value = safe.sidebarLabel;
    sidebarOrder.value = safe.sidebarOrder === null ? '' : String(safe.sidebarOrder);
    sidebarHidden.checked = safe.sidebarHidden;
    template.value = safe.template === 'splash' ? 'splash' : '';
    heroTitle.value = safe.heroTitle;
    heroTagline.value = safe.heroTagline;
    heroImage.value = safe.heroImage;
  };

  const readForm = (): PageMeta => {
    const rawOrder = sidebarOrder.value.trim();
    const order = rawOrder === '' ? null : Number(rawOrder);
    return {
      title: title.value.trim(),
      description: description.value.trim(),
      sidebarLabel: sidebarLabel.value.trim(),
      sidebarOrder: order,
      sidebarHidden: sidebarHidden.checked,
      template: template.value === 'splash' ? 'splash' : '',
      heroTitle: heroTitle.value.trim(),
      heroTagline: heroTagline.value.trim(),
      heroImage: heroImage.value.trim(),
      hasHero: Boolean(heroTitle.value.trim() || heroTagline.value.trim() || heroImage.value.trim()),
    };
  };

  const validateFormMeta = (next: PageMeta): string | null => {
    if (!next.title) return 'A page needs a title.';
    if (next.sidebarOrder !== null && (!Number.isFinite(next.sidebarOrder) || !Number.isInteger(next.sidebarOrder) || next.sidebarOrder < 0)) {
      return 'Sidebar order must be a whole number, or empty.';
    }
    return null;
  };

  const updatePreserved = (frontmatter: string): void => {
    let keys: string[] = [];
    try {
      keys = Object.keys(parseFrontmatter(frontmatter)).filter((key) => !KNOWN_META_KEYS.has(key));
    } catch {
      keys = [];
    }
    preservedList.replaceChildren();
    if (!keys.length) {
      preservedList.append(el('li', { class: 'ad-inspector-note', text: 'No extra keys.' }));
      return;
    }
    for (const key of keys) preservedList.append(el('li', { text: key }));
  };

  const generateYamlFromForm = (): string => {
    const state = handlers.getFrontmatterState();
    const candidate = readForm();
    const invalid = validateFormMeta(candidate);
    if (invalid) throw new Error(invalid);
    return applyMeta(state.frontmatter, candidate, state.snapshotMeta);
  };

  const setMode = (next: MetaMode): void => {
    showError('');
    if (next === mode) return;
    if (next === 'yaml') {
      // Show the current form values as YAML (including unsaved form edits).
      try {
        const state = handlers.getFrontmatterState();
        yamlInput.value = applyMeta(state.frontmatter, readForm(), state.snapshotMeta);
        updatePreserved(yamlInput.value);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        showError(message, message.toLowerCase().includes('order') ? sidebarOrder : title);
        return;
      }
    } else {
      const problem = validateFrontmatterText(yamlInput.value);
      if (problem) {
        showError(problem, yamlInput);
        return;
      }
      try {
        fillForm(readMeta(yamlInput.value));
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err), yamlInput);
        return;
      }
    }
    mode = next;
    formPanel.hidden = mode !== 'form';
    yamlPanel.hidden = mode !== 'yaml';
    modeFormButton.classList.toggle('is-active', mode === 'form');
    modeFormButton.setAttribute('aria-pressed', mode === 'form' ? 'true' : 'false');
    modeYamlButton.classList.toggle('is-active', mode === 'yaml');
    modeYamlButton.setAttribute('aria-pressed', mode === 'yaml' ? 'true' : 'false');
    applyButton.textContent = mode === 'form' ? 'Apply details' : 'Apply YAML';
  };
  modeFormButton.addEventListener('click', () => setMode('form'));
  modeYamlButton.addEventListener('click', () => setMode('yaml'));

  applyButton.addEventListener('click', () => {
    showError('');
    if (mode === 'form') {
      const next = readForm();
      const invalid = validateFormMeta(next);
      if (invalid) {
        showError(invalid, invalid.includes('order') ? sidebarOrder : title);
        return;
      }
      try {
        handlers.onApplyMeta(next);
        fillForm(next);
      } catch (err) {
        showError(err instanceof Error ? err.message : String(err), title);
      }
      return;
    }
    const problem = validateFrontmatterText(yamlInput.value);
    if (problem) {
      showError(problem, yamlInput);
      return;
    }
    try {
      const applied = handlers.onApplyYaml(yamlInput.value);
      fillForm(applied);
      updatePreserved(yamlInput.value);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err), yamlInput);
    }
  });

  /* ------------------------------------------------------------- sync APIs */
  fillForm(formMeta);
  updatePreserved(handlers.getFrontmatterState().frontmatter);

  return {
    element,
    syncMeta(meta) {
      const safe = normaliseMeta(meta);
      // Update fields not currently being edited, and keep YAML in step when
      // the YAML textarea is not focused.
      formMeta = { ...safe };
      const controls: Array<[HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, string]> = [
        [title, safe.title],
        [description, safe.description],
        [sidebarLabel, safe.sidebarLabel],
        [sidebarOrder, safe.sidebarOrder === null ? '' : String(safe.sidebarOrder)],
        [template, safe.template === 'splash' ? 'splash' : ''],
        [heroTitle, safe.heroTitle],
        [heroTagline, safe.heroTagline],
        [heroImage, safe.heroImage],
      ];
      for (const [control, value] of controls) {
        if (document.activeElement !== control) control.value = value;
      }
      if (document.activeElement !== sidebarHidden) sidebarHidden.checked = safe.sidebarHidden;
      if (mode === 'yaml' && document.activeElement !== yamlInput) {
        try {
          const state = handlers.getFrontmatterState();
          yamlInput.value = applyMeta(state.frontmatter, safe, state.snapshotMeta);
          updatePreserved(yamlInput.value);
        } catch {
          /* leave typed YAML untouched */
        }
      }
    },
    syncFromPage(meta) {
      showError('');
      fillForm(meta);
      const state = handlers.getFrontmatterState();
      updatePreserved(state.frontmatter);
      if (mode === 'yaml') {
        try {
          yamlInput.value = applyMeta(state.frontmatter, normaliseMeta(meta), state.snapshotMeta);
        } catch {
          yamlInput.value = state.frontmatter;
        }
      }
    },
    setAnalysis(analysis) {
      const s = analysis.stats;
      statValues['stat-words'].textContent = s.words.toLocaleString('en-US');
      statValues['stat-characters'].textContent = s.characters.toLocaleString('en-US');
      statValues['stat-paragraphs'].textContent = String(s.paragraphs);
      statValues['stat-headings'].textContent = String(s.headings);
      statValues['stat-images'].textContent = String(s.images);
      statValues['stat-code'].textContent = String(s.codeBlocks);
      statValues['stat-tables'].textContent = String(s.tables);
      statValues['stat-reading'].textContent = s.readingMinutes ? s.readingMinutes + ' min' : '—';
      const errors = analysis.issues.filter((issue) => issue.level === 'error').length;
      const warnings = analysis.issues.filter((issue) => issue.level === 'warning').length;
      const nextSummary =
        errors || warnings
          ? errors + ' error' + (errors === 1 ? '' : 's') + ' · ' + warnings + ' warning' + (warnings === 1 ? '' : 's')
          : 'No issues detected.';
      if (validationSummary.textContent !== nextSummary) validationSummary.textContent = nextSummary;
      validationSummary.className = 'ad-inspector-summary' + (errors ? ' is-error' : warnings ? ' is-warning' : ' is-ok');
      validationList.replaceChildren();
      for (const issue of analysis.issues) {
        validationList.append(
          el(
            'li',
            { class: 'ad-validation-item is-' + issue.level },
            el('span', { class: 'ad-pill ' + (issue.level === 'error' ? 'is-error' : 'is-warning'), text: issue.level }),
            el('span', { class: 'ad-validation-text', text: issue.message })
          )
        );
      }
      if (s.preservedBlocks > 0) {
        validationList.append(
          el(
            'li',
            { class: 'ad-validation-item is-warning', 'data-testid': 'preserved-blocks-note' },
            el('span', { class: 'ad-pill is-warning', text: 'preserved' }),
            el('span', {
              class: 'ad-validation-text',
              text:
                s.preservedBlocks +
                ' unsupported MDX/HTML block' +
                (s.preservedBlocks === 1 ? ' is' : 's are') +
                ' preserved verbatim as source and cannot be edited visually.',
            })
          )
        );
      }
      if (draftState.textContent !== analysis.draft.label) draftState.textContent = analysis.draft.label;
      draftState.className = 'ad-inspector-draft-state is-' + analysis.draft.tone;
      if (draftDetail.textContent !== analysis.draft.detail) draftDetail.textContent = analysis.draft.detail;
    },
    focusTitle() {
      if (mode !== 'form') setMode('form');
      title.focus();
    },
    destroy() {
      element.remove();
    },
  };
}
