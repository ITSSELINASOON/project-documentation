/*
 * Studio module: Overview.
 *
 * Project-scoped landing page summarising real repository data: document
 * statistics, basic health, publishing signals (when the token can read them),
 * pending review requests, recent activity and quick links to every module.
 */
import type { StudioContext, StudioModuleId } from './types.ts';
import { CMS_PATHS, type ActivityData, type CollaborationData } from '../../../lib/cms/models.ts';
import { parsePage } from '../../../lib/editor/page.ts';
import { validatePage } from '../../../lib/editor/validation.ts';
import { computeDocumentStats } from '../../../lib/editor/document-stats.ts';
import { formatDate, moduleHeader, panel, pill, shortSha, button, el, loadingState, errorState, emptyState } from './ui.ts';

function safeParse<T>(text: string | null | undefined): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function statCard(value: string, label: string, note: string, testid?: string): HTMLElement {
  return el(
    'div',
    { class: 'ad-studio-stat', 'data-testid': testid ?? null },
    el('span', { class: 'ad-studio-stat-value', text: value }),
    el('span', { class: 'ad-studio-stat-label', text: label }),
    el('span', { class: 'ad-studio-stat-note', text: note })
  );
}

export async function render(host: HTMLElement, ctx: StudioContext): Promise<void> {
  host.replaceChildren(loadingState('Loading project overview…', 'studio-loading', 'overview'));
  try {
    const snapshot = await ctx.getSnapshot(true);
    let words = 0;
    let headings = 0;
    let errors = 0;
    let warnings = 0;
    let invalidPages = 0;
    for (const page of snapshot.pages) {
      try {
        const compiled = parsePage(page.text);
        const stats = computeDocumentStats(compiled.document);
        words += stats.words;
        headings += stats.headings;
        const issues = validatePage(compiled.document, compiled.meta);
        errors += issues.filter((issue) => issue.level === 'error').length;
        warnings += issues.filter((issue) => issue.level === 'warning').length;
      } catch {
        invalidPages += 1;
        errors += 1;
      }
    }
    const [activityFile, collabFile] = await Promise.all([
      ctx.client.readText(CMS_PATHS.activity).catch(() => null),
      ctx.client.readText(CMS_PATHS.collaboration).catch(() => null),
    ]);
    const activity = safeParse<ActivityData>(activityFile?.text);
    const collaboration = safeParse<CollaborationData>(collabFile?.text);
    const openReviews = (collaboration?.reviews ?? []).filter((review) => review.status === 'open' || review.status === 'changes_requested');
    const events = (activity?.events ?? []).slice(0, 8);
    let draftCount = 0;
    try {
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key && key.startsWith('vw.docs.draft:')) draftCount += 1;
      }
    } catch {
      /* storage unavailable */
    }

    /* ------------------------------------------------ publishing signals */
    const publishHost = el('div', { class: 'ad-studio-stack', 'data-testid': 'overview-publishing' }, loadingState('Reading deployment status…', 'overview-publishing-loading', 'publish'));
    void (async () => {
      const [runsResult, deploymentsResult, buildResult] = await Promise.allSettled([
        ctx.client.listWorkflowRuns({ perPage: 5 }),
        ctx.client.listDeployments({ perPage: 3 }),
        ctx.client.getLatestPagesBuild(),
      ]);
      if (!host.isConnected) return;
      const runs = runsResult.status === 'fulfilled' ? runsResult.value : [];
      const deployments = deploymentsResult.status === 'fulfilled' ? deploymentsResult.value : [];
      const build = buildResult.status === 'fulfilled' ? buildResult.value : null;
      const errors: string[] = [];
      if (runsResult.status === 'rejected') errors.push('Workflow runs: ' + (runsResult.reason instanceof Error ? runsResult.reason.message : String(runsResult.reason)));
      if (deploymentsResult.status === 'rejected') errors.push('Deployments: ' + (deploymentsResult.reason instanceof Error ? deploymentsResult.reason.message : String(deploymentsResult.reason)));
      if (buildResult.status === 'rejected') errors.push('Pages build: ' + (buildResult.reason instanceof Error ? buildResult.reason.message : String(buildResult.reason)));
      publishHost.replaceChildren();
      if (errors.length) publishHost.append(el('p', { class: 'ad-studio-muted', text: errors.join(' · ') }));
      if (!runs.length && !deployments.length && !build) {
        publishHost.append(
          el('p', {
            class: 'ad-studio-muted',
            text: 'No workflow runs, deployments or Pages builds are visible. This usually means the token lacks Actions/Pages read permission or no workflow has run yet.',
          })
        );
      } else {
        const latestRun = runs[0];
        if (latestRun) {
          publishHost.append(
            el(
              'div',
              { class: 'ad-studio-list-item' },
              el(
                'div',
                { class: 'ad-studio-list-main' },
                el('span', { class: 'ad-studio-list-title', text: latestRun.name + ' #' + latestRun.runNumber }),
                el('span', { class: 'ad-studio-list-meta' }, el('span', { text: (latestRun.conclusion || latestRun.status) + ' · ' + latestRun.branch + ' @ ' + shortSha(latestRun.headSha) }), el('span', { text: formatDate(latestRun.createdAt) }))
              ),
              el('a', { class: 'ad-btn ghost small', href: latestRun.htmlUrl, target: '_blank', rel: 'noreferrer', text: 'Open run' })
            )
          );
        }
        const latestDeployment = deployments[0];
        if (latestDeployment) {
          publishHost.append(
            el(
              'div',
              { class: 'ad-studio-list-item' },
              el(
                'div',
                { class: 'ad-studio-list-main' },
                el('span', { class: 'ad-studio-list-title', text: 'Deployment · ' + latestDeployment.environment }),
                el('span', { class: 'ad-studio-list-meta' }, el('span', { text: latestDeployment.latestState + ' · ' + shortSha(latestDeployment.sha) }), el('span', { text: formatDate(latestDeployment.updatedAt) }))
              )
            )
          );
        }
        if (build) {
          publishHost.append(
            el(
              'div',
              { class: 'ad-studio-list-item' },
              el(
                'div',
                { class: 'ad-studio-list-main' },
                el('span', { class: 'ad-studio-list-title', text: 'GitHub Pages build · ' + build.status }),
                el('span', { class: 'ad-studio-list-meta' }, el('span', { text: shortSha(build.commit) }), el('span', { text: formatDate(build.updatedAt) }))
              )
            )
          );
        }
      }
      publishHost.append(button('Open publishing dashboard', () => void ctx.openModule('publishing'), { variant: 'ghost', testid: 'overview-open-publishing' }));
    })();

    const quickLinks: Array<[string, string, StudioModuleId]> = [
      ['History & recovery', 'Compare revisions, restore pages and recover deleted documents or assets.', 'history'],
      ['Publishing', 'Workflow runs, deployments, previews and scheduled updates.', 'publishing'],
      ['Content tools', 'Templates, snippets, reusable blocks and folder metadata.', 'content'],
      ['Health & graph', 'Broken links, orphan pages, consistency checks and dependency graph.', 'health'],
      ['SEO & discoverability', 'Metadata editor, redirects, sitemap and navigation inspection.', 'seo'],
      ['Insights & reports', 'Documentation statistics, analytics adapters and exports.', 'insights'],
      ['Collaboration', 'Workspace roles, review requests, comments and activity log.', 'collaboration'],
      ['Automation', 'Rules, GitHub Actions execution, webhooks and run history.', 'automation'],
      ['Import & export', 'Migration assistant, backups, exports and archive validation.', 'portability'],
    ];

    const reviewRows = openReviews.slice(0, 6).map((review) =>
      el(
        'div',
        { class: 'ad-studio-list-item' },
        el(
          'div',
          { class: 'ad-studio-list-main' },
          el('span', { class: 'ad-studio-list-title', text: review.title }),
          el('span', { class: 'ad-studio-list-meta' }, el('span', { text: review.author }), el('span', { class: 'ad-studio-path', text: review.path }), el('span', { text: formatDate(review.createdAt) }))
        ),
        pill(review.status, 'warn')
      )
    );

    const recentRows = ctx.preferences.recentDocuments.slice(0, 6).map((path) =>
      button(path.replace(ctx.config.contentRoot + '/', ''), () => void ctx.openPage(path), { variant: 'ghost', testid: 'overview-recent-open' })
    );

    host.replaceChildren(
      el(
        'div',
        { class: 'ad-studio-stack' },
        moduleHeader(
          ctx.project ? ctx.project.name + ' overview' : 'Site overview',
          'Live repository summary for ' + ctx.config.repo + ' @ ' + ctx.config.branch + ' (snapshot ' + formatDate(snapshot.loadedAt) + ', head ' + shortSha(snapshot.headSha) + ').',
          [
            button('Refresh', () => void ctx.refresh(), { testid: 'overview-refresh' }),
            button('Open Dashboard', () => {
              const dashboard = document.getElementById('dashboard-open') as HTMLButtonElement | null;
              dashboard?.click();
            }, { variant: 'ghost', testid: 'overview-dashboard' }),
          ]
        ),
        el(
          'div',
          { class: 'ad-studio-stats', 'data-testid': 'overview-stats' },
          statCard(String(snapshot.pages.length), 'Pages', 'Markdown/MDX documents in scope'),
          statCard(words.toLocaleString('en-US'), 'Words', 'Across all pages'),
          statCard(String(snapshot.imagePaths.length), 'Assets', 'Images in repository images/ folders'),
          statCard(String(headings), 'Headings', 'Document outline entries'),
          statCard(String(errors), 'Page errors', invalidPages ? invalidPages + ' page(s) could not be parsed' : 'Blocking validation issues'),
          statCard(String(warnings + events.length), 'Signals', warnings + ' page warnings · ' + events.length + ' recent events'),
          statCard(String(openReviews.length), 'Pending reviews', 'Open or changes-requested requests'),
          statCard(String(draftCount), 'Local drafts', 'Saved in this browser only')
        ),
        el(
          'div',
          { class: 'ad-studio-grid cols-2' },
          panel('Publishing status', [publishHost], {
            subtitle: 'Workflow runs, deployments and Pages builds from GitHub (where the token has permission).',
            actions: [button('Publishing', () => void ctx.openModule('publishing'), { variant: 'ghost' })],
            testid: 'overview-publishing-panel',
          }),
          panel('Documentation health', [
            el('div', { class: 'ad-studio-row' },
              pill(errors ? errors + ' errors' : 'No blocking errors', errors ? 'err' : 'ok'),
              pill(warnings ? warnings + ' warnings' : 'No warnings', warnings ? 'warn' : 'ok')
            ),
            el('p', {
              text: 'Run the dedicated health module for broken-link analysis, orphan detection, duplicate content, consistency suggestions and the interactive dependency graph.',
            }),
            button('Run health checks', () => void ctx.openModule('health'), { variant: 'primary', testid: 'overview-open-health' }),
          ], { testid: 'overview-health-panel' })
        ),
        el(
          'div',
          { class: 'ad-studio-grid cols-2' },
          panel('Pending reviews', reviewRows.length ? [el('div', { class: 'ad-studio-list' }, ...reviewRows)] : [emptyState('No pending reviews', 'Create review requests from the Collaboration module.', [button('Open collaboration', () => void ctx.openModule('collaboration'), { variant: 'ghost' })], 'overview-reviews-empty')], {
            actions: [button('Collaboration', () => void ctx.openModule('collaboration'), { variant: 'ghost' })],
          }),
          panel('Recent activity', events.length
            ? [
                el(
                  'div',
                  { class: 'ad-studio-timeline', 'data-testid': 'overview-activity' },
                  ...events.map((event) =>
                    el(
                      'div',
                      { class: 'ad-studio-timeline-item' },
                      el('strong', { text: event.type + ' ' }),
                      el('span', { text: event.summary }),
                      el('span', { class: 'ad-studio-muted', text: ' · ' + event.actor + ' · ' + formatDate(event.at) })
                    )
                  )
                ),
              ]
            : [emptyState('No activity recorded yet', 'Mutations performed through Studio modules record activity events here.', [], 'overview-activity-empty')], {
            actions: [button('Open activity', () => void ctx.openModule('collaboration'), { variant: 'ghost' })],
          })
        ),
        panel('Quick access', [
          el(
            'div',
            { class: 'ad-studio-grid cols-3' },
            ...quickLinks.map(([title, description, moduleId]) =>
              el(
                'div',
                { class: 'ad-studio-list-item' },
                el('div', { class: 'ad-studio-list-main' },
                  el('span', { class: 'ad-studio-list-title', text: title }),
                  el('span', { class: 'ad-studio-muted', text: description })
                ),
                button('Open', () => void ctx.openModule(moduleId), { variant: 'ghost', testid: 'overview-open-' + moduleId })
              )
            )
          ),
        ], { testid: 'overview-quick-links' }),
        recentRows.length
          ? panel('Recent documents', [el('div', { class: 'ad-studio-row' }, ...recentRows)], { testid: 'overview-recent-documents' })
          : null
      )
    );
  } catch (err) {
    host.replaceChildren(errorState(err instanceof Error ? err.message : String(err), () => void render(host, ctx)));
  }
}
