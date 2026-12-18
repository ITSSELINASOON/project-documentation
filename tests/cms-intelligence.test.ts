import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analyzeDependencies,
  buildDocumentGraph,
  checkConsistency,
  filterGraph,
  getBacklinks,
  getOrphanNodes,
  getOutgoing,
  getRelatedDocuments,
  graphStats,
  healthSummary,
  isIndexOrRootNode,
  runHealthChecks,
  severityRank,
  type DocumentGraph,
  type GraphNode,
  type HealthIssue,
  type IntelligencePage,
} from '../src/lib/cms/intelligence.ts';
import { parsePage, serializePage } from '../src/lib/editor/page.ts';

const CONTENT = 'src/content/docs';
const BASE = '/docs';
const GRID = CONTENT + '/alpha/images/grid.png';
const SCHEMATIC = CONTENT + '/beta/images/schematic.webp';

const A_INDEX = CONTENT + '/alpha/index.mdx';
const A_GUIDE = CONTENT + '/alpha/guide.mdx';
const A_ORPHAN = CONTENT + '/alpha/orphan.mdx';
const B_OVERVIEW = CONTENT + '/beta/overview.mdx';
const B_RELATED = CONTENT + '/beta/related.mdx';
const B_PROBLEM = CONTENT + '/beta/problem.mdx';
const ROOT_INDEX = CONTENT + '/index.mdx';

function page(frontmatter: string, body: string): string {
  return '---\n' + frontmatter + '\n---\n\n' + body + '\n';
}

function at(relative: string, text: string): IntelligencePage {
  return { path: CONTENT + '/' + relative, text };
}

function nodeFor(graph: DocumentGraph, path: string): GraphNode {
  const node = graph.nodes.find((entry) => entry.path === path);
  assert.ok(node, 'expected graph node for ' + path);
  return node;
}

function issuesWith(issues: HealthIssue[], code: string, path?: string): HealthIssue[] {
  return issues.filter((issue) => issue.code === code && (path === undefined || issue.path === path));
}

/**
 * A realistic documentation snapshot: index, two Alpha pages (one with a
 * preserved raw MDX block, table, callout, code fence and inline code) and two
 * Beta pages. Every link, image and heading is valid.
 */
function healthyPages(): IntelligencePage[] {
  return [
    at(
      'index.mdx',
      page(
        'title: VoxelWorld documentation\ndescription: Guides and reference for the VoxelWorld engine.',
        [
          'Welcome to the VoxelWorld documentation. Start with the [Alpha overview](./alpha/) or read the [Beta guide](./beta/overview/).',
          '',
          '## Documentation map',
          '',
          '- [Alpha overview](./alpha/)',
          '- [Beta guide](./beta/overview/)',
        ].join('\n')
      )
    ),
    at(
      'alpha/index.mdx',
      page(
        'title: Alpha overview\ndescription: Overview of the Alpha project and its guides.',
        [
          'Alpha is a small VoxelWorld sample project that renders a voxel grid in the browser.',
          '',
          '## Setup',
          '',
          'Follow the [guide](./guide/) to install dependencies, then review the [Beta guide](../beta/overview/).',
          '',
          '![Alpha grid](./images/grid.png)',
          '',
          '| Option | Default | Purpose |',
          '| --- | --- | --- |',
          '| `size` | `16` | Grid width in blocks |',
          '',
          ':::note',
          'The grid image is rendered from the shared Alpha sample scene.',
          ':::',
        ].join('\n')
      )
    ),
    at(
      'alpha/guide.mdx',
      page(
        'title: Alpha guide\ndescription: Step-by-step instructions for building the Alpha sample.',
        [
          'This guide walks through building the Alpha project with the VoxelWorld toolchain.',
          '',
          '## Steps',
          '',
          '1. Install dependencies with `pnpm install`.',
          '2. Run the local build and open the preview.',
          '',
          '### Verify the grid',
          '',
          '```js',
          'const grid = { size: 16 };',
          '// [not a link](./missing/) ![not an image](./images/missing.png) <a href="./missing/">x</a>',
          '```',
          '',
          'The inline code `[ignored](./missing/)` and `<span data-role="badge">` are not links.',
          '',
          '<CalloutCard title="Next steps" href="../../beta/overview/">',
          '  Read the [Beta guide](../../beta/overview/) for rendering details.',
          '</CalloutCard>',
          '',
          '![Alpha grid again](./images/grid.png)',
          '',
          'Go back to the [Alpha overview](../) when you are done.',
        ].join('\n')
      )
    ),
    at(
      'beta/overview.mdx',
      page(
        'title: Beta rendering guide\ndescription: How the Beta renderer draws voxels on GitHub Pages.',
        [
          'The Beta renderer extends VoxelWorld with chunked meshing and a compact material table.',
          '',
          '## Meshing pipeline',
          '',
          'Read the [Alpha guide](/docs/alpha/guide/) before tuning chunk sizes, then check the [Alpha overview](../../alpha/).',
          '',
          '![Renderer schematic](./images/schematic.webp)',
          '',
          ':::tip',
          'Keep chunk sizes small while profiling.',
          ':::',
          '',
          'See the [Beta related notes](../related/) for shared targets.',
        ].join('\n')
      )
    ),
    at(
      'beta/related.mdx',
      page(
        'title: Beta related notes\ndescription: Cross-references that share targets with Alpha pages.',
        [
          'These notes cross-reference the [Alpha overview](../../alpha/) and the [Beta guide](../overview/).',
          '',
          '## References',
          '',
          'See the [Alpha guide](../../alpha/guide/) and the [Beta guide](../overview/) for more context. Project news lives on [GitHub](https://github.com/example/voxelworld).',
          '',
          '- [Alpha overview](../../alpha/)',
          '- [Beta guide](../overview/)',
          '',
          '![Alpha grid](../alpha/images/grid.png)',
        ].join('\n')
      )
    ),
  ];
}

function graphPages(): IntelligencePage[] {
  return [
    ...healthyPages(),
    at(
      'alpha/orphan.mdx',
      page('title: Unlinked notes\ndescription: Notes that nothing links to yet.', 'These orphan notes have content but no inbound links.')
    ),
    at(
      'beta/problem.mdx',
      page(
        'title: Problem notes\ndescription: Fixture page with broken and reference-style links.',
        [
          '## Broken targets',
          '',
          'See [Missing guide](./missing/) and [Missing relative](../../nope/) for details.',
          '',
          '## Reference links',
          '',
          'Read the [Alpha guide][alpha-guide] and [Beta overview][beta-overview] before continuing.',
          '',
          '[alpha-guide]: ../../alpha/guide/',
          '[beta-overview]: ../overview/',
          '',
          '![Alpha grid reference][grid-ref]',
          '',
          '[grid-ref]: ../alpha/images/grid.png',
          '',
          '## External targets',
          '',
          '- [External docs](https://example.com/reference)',
          '- [Email us](mailto:docs@example.com)',
          '- [Back to top](#broken-targets)',
        ].join('\n')
      )
    ),
  ];
}

type GraphTestOptions = Parameters<typeof buildDocumentGraph>[1] &
  Partial<Pick<Parameters<typeof runHealthChecks>[1], 'projectSlug' | 'assetsInventory'>>;

function graphOptions(extra: Partial<GraphTestOptions> = {}): GraphTestOptions {
  return { contentRoot: CONTENT, siteBase: BASE, ...extra };
}

/* --------------------------------------------------------------- graph tests */

test('buildDocumentGraph maps nodes, links, references, images, external and broken links', () => {
  const pages = graphPages();
  const graph = buildDocumentGraph(pages, graphOptions({ imagePaths: [GRID, SCHEMATIC] }));

  assert.deepEqual(
    graph.nodes.map((node) => node.path),
    [A_GUIDE, A_INDEX, A_ORPHAN, B_OVERVIEW, B_PROBLEM, B_RELATED, ROOT_INDEX].sort((a, b) => a.localeCompare(b))
  );
  assert.equal(graph.generatedAt, undefined);
  assert.equal(nodeFor(graph, ROOT_INDEX).id, ROOT_INDEX);
  assert.equal(nodeFor(graph, ROOT_INDEX).route, '/');
  assert.equal(nodeFor(graph, ROOT_INDEX).project, '');
  assert.equal(nodeFor(graph, ROOT_INDEX).folder, CONTENT);
  assert.equal(nodeFor(graph, ROOT_INDEX).inbound, 0);
  assert.equal(nodeFor(graph, ROOT_INDEX).outbound, 4);

  const guide = nodeFor(graph, A_GUIDE);
  assert.equal(guide.title, 'Alpha guide');
  assert.equal(guide.description, 'Step-by-step instructions for building the Alpha sample.');
  assert.equal(guide.project, 'alpha');
  assert.equal(guide.folder, CONTENT + '/alpha');
  assert.equal(guide.route, '/alpha/guide/');
  assert.deepEqual(guide.headings, [
    { level: 2, text: 'Steps' },
    { level: 3, text: 'Verify the grid' },
  ]);
  assert.equal(guide.inbound, 4); // alpha/index, beta/overview, beta/related, beta/problem (reference)
  assert.equal(guide.outbound, 4); // two raw-block links to beta/overview, back link, image
  assert.equal(guide.issues, 0);
  assert.ok(guide.words > 10);
  assert.equal(guide.externalOutbound, 0);

  const related = nodeFor(graph, B_RELATED);
  assert.equal(related.externalOutbound, 1);
  assert.equal(related.outbound, 7);

  // Raw MDX block targets and parsed image nodes.
  const outgoingGuide = getOutgoing(graph, A_GUIDE);
  const rawLinks = outgoingGuide.filter((edge) => edge.kind === 'link' && edge.target === B_OVERVIEW);
  assert.equal(rawLinks.length, 2);
  for (const edge of rawLinks) {
    assert.equal(edge.source, A_GUIDE);
    assert.equal(edge.section, 'Verify the grid');
    assert.equal(edge.external, false);
  }
  const guideImage = outgoingGuide.find((edge) => edge.kind === 'image');
  assert.ok(guideImage);
  assert.equal(guideImage.target, GRID);
  assert.equal(guideImage.targetRaw, './images/grid.png');
  assert.equal(guideImage.missing, undefined);

  // Code fences and inline code are never treated as links or images.
  assert.ok(!outgoingGuide.some((edge) => edge.targetRaw.includes('missing')));
  assert.ok(!outgoingGuide.some((edge) => edge.targetRaw.includes('not a link')));

  // Image edge from alpha/index carries line and section.
  const gridEdge = getOutgoing(graph, A_INDEX).find((edge) => edge.kind === 'image');
  assert.ok(gridEdge);
  assert.equal(gridEdge.target, GRID);
  assert.equal(gridEdge.section, 'Setup');
  assert.equal(gridEdge.line, 12);

  // Broken internal links become kind 'broken' with an empty target.
  const broken = graph.edges.filter((edge) => edge.kind === 'broken');
  assert.equal(broken.length, 2);
  for (const edge of broken) {
    assert.equal(edge.source, B_PROBLEM);
    assert.equal(edge.target, '');
    assert.equal(edge.external, false);
    assert.equal(edge.section, 'Broken targets');
    assert.equal(edge.line, 8);
  }
  assert.deepEqual(broken.map((edge) => edge.targetRaw).sort(), ['../../nope/', './missing/']);

  // Reference-style links and images resolve from definition lines.
  const problemOutgoing = getOutgoing(graph, B_PROBLEM);
  const references = problemOutgoing.filter((edge) => edge.kind === 'reference');
  assert.equal(references.length, 2);
  const refToGuide = references.find((edge) => edge.target === A_GUIDE);
  const refToOverview = references.find((edge) => edge.target === B_OVERVIEW);
  assert.ok(refToGuide && refToOverview);
  assert.equal(refToGuide.targetRaw, '../../alpha/guide/');
  assert.equal(refToGuide.line, 12);
  assert.equal(refToGuide.section, 'Reference links');
  assert.equal(refToOverview.targetRaw, '../overview/');
  const refImage = problemOutgoing.find((edge) => edge.kind === 'image');
  assert.ok(refImage);
  assert.equal(refImage.target, GRID);
  assert.equal(refImage.line, 17);
  assert.equal(refImage.section, 'Reference links');
  assert.equal(problemOutgoing.length, 5);

  // External http(s) links live outside internal edges; mailto and fragments are ignored.
  const externalLinks = graph.externalLinks ?? [];
  assert.equal(externalLinks.length, 2);
  assert.deepEqual(
    externalLinks.map((link) => link.target).sort(),
    ['https://example.com/reference', 'https://github.com/example/voxelworld']
  );
  for (const link of externalLinks) {
    assert.equal(link.external, true);
    assert.equal(link.kind, 'link');
  }
  assert.equal(nodeFor(graph, B_PROBLEM).externalOutbound, 1);
  assert.ok(!graph.edges.some((edge) => edge.external !== false));
  assert.ok(!graph.edges.some((edge) => /mailto:|#broken-targets|example\.com|github\.com/.test(edge.targetRaw)));

  // Ids are unique across nodes, edges and external links.
  const ids = [...graph.nodes.map((node) => node.id), ...graph.edges.map((edge) => edge.id), ...externalLinks.map((link) => link.id)];
  assert.equal(new Set(ids).size, ids.length);

  // imagePaths marks relative images that are absent from the list.
  const withMissing = buildDocumentGraph(graphPages(), graphOptions({ imagePaths: [SCHEMATIC] }));
  const missingGrid = getOutgoing(withMissing, A_INDEX).find((edge) => edge.kind === 'image');
  const presentSchematic = getOutgoing(withMissing, B_OVERVIEW).find((edge) => edge.kind === 'image');
  assert.equal(missingGrid?.missing, true);
  assert.equal(presentSchematic?.missing, undefined);
  const noImageList = buildDocumentGraph(graphPages(), graphOptions());
  assert.ok(noImageList.edges.filter((edge) => edge.kind === 'image').every((edge) => edge.missing === undefined));

  // projectOf overrides project detection, with null meaning no project.
  const custom = buildDocumentGraph(
    healthyPages(),
    graphOptions({ projectOf: (path) => (path.includes('/beta/') ? 'custom' : null) })
  );
  assert.equal(nodeFor(custom, B_OVERVIEW).project, 'custom');
  assert.equal(nodeFor(custom, A_GUIDE).project, '');

  // Deterministic output for repeated builds.
  assert.deepEqual(buildDocumentGraph(graphPages(), graphOptions({ imagePaths: [GRID, SCHEMATIC] })), graph);
});

test('graph keeps remote images as external links and ignores unsafe targets', () => {
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Home page.', '[Alpha](./alpha/a/)')),
    at(
      'alpha/a.mdx',
      page(
        'title: Media\ndescription: Media policy fixture.',
        [
          '## Media',
          '',
          '![Remote](https://cdn.example.com/remote.png)',
          '',
          '![Bad data](data:image/png;base64,AAAA)',
          '',
          '![Bad proto](//cdn.example.com/x.png)',
          '',
          'Unsafe [click](javascript:alert(1)) link and [external](https://example.com/page) and [mail](mailto:a@b.c).',
        ].join('\n')
      )
    ),
  ];
  const graph = buildDocumentGraph(pages, graphOptions());
  const aPath = CONTENT + '/alpha/a.mdx';
  assert.deepEqual(getOutgoing(graph, aPath), []);
  const external = graph.externalLinks ?? [];
  assert.equal(external.length, 2);
  assert.deepEqual(external.map((link) => link.kind).sort(), ['image', 'link']);
  assert.deepEqual(external.map((link) => link.target).sort(), ['https://cdn.example.com/remote.png', 'https://example.com/page']);
  assert.ok(external.every((link) => link.external === true));
  assert.equal(nodeFor(graph, aPath).externalOutbound, 2);

  const result = runHealthChecks(pages, graphOptions());
  const unsafeLinks = issuesWith(result.issues, 'unsafe-link', aPath);
  assert.equal(unsafeLinks.length, 1);
  assert.match(unsafeLinks[0].message, /javascript:alert\(1\)/);
  const unsafeImages = issuesWith(result.issues, 'unsafe-image', aPath);
  assert.equal(unsafeImages.length, 2);
  assert.match(unsafeImages[0].message, /blocked scheme|protocol-relative/);
  assert.equal(issuesWith(result.issues, 'broken-link').length, 0);
  assert.equal(issuesWith(result.issues, 'broken-image').length, 0);
});

test('backlinks, outgoing, orphans, related documents, stats and filters', () => {
  const graph = buildDocumentGraph(graphPages(), graphOptions({ imagePaths: [GRID, SCHEMATIC] }));

  const backlinks = getBacklinks(graph, A_GUIDE);
  assert.equal(backlinks.length, 4);
  assert.deepEqual(backlinks.map((edge) => edge.sourceTitle).sort(), [
    'Alpha overview',
    'Beta related notes',
    'Beta rendering guide',
    'Problem notes',
  ]);
  assert.ok(backlinks.every((edge) => edge.target === A_GUIDE && edge.source !== A_GUIDE));
  assert.deepEqual(getBacklinks(graph, ROOT_INDEX), []);
  assert.deepEqual(getBacklinks(graph, 'src/content/docs/unknown.mdx'), []);

  const outgoing = getOutgoing(graph, A_GUIDE);
  assert.equal(outgoing.length, 4);
  assert.ok(outgoing.every((edge) => edge.source === A_GUIDE));
  assert.deepEqual(getOutgoing(graph, 'src/content/docs/unknown.mdx'), []);

  assert.deepEqual(getOrphanNodes(graph).map((node) => node.path), [A_ORPHAN, B_PROBLEM]);
  assert.deepEqual(
    getOrphanNodes(graph, true).map((node) => node.path),
    [A_ORPHAN, B_PROBLEM, ROOT_INDEX].sort((a, b) => a.localeCompare(b))
  );
  assert.equal(isIndexOrRootNode(nodeFor(graph, ROOT_INDEX)), true);
  assert.equal(isIndexOrRootNode(nodeFor(graph, A_INDEX)), true);
  assert.equal(isIndexOrRootNode(nodeFor(graph, A_GUIDE)), false);

  const related = getRelatedDocuments(graph, A_INDEX);
  assert.ok(related.every((entry) => entry.path !== A_INDEX));
  for (let index = 1; index < related.length; index += 1) {
    assert.ok(related[index - 1].score >= related[index].score);
  }
  const relatedBeta = related.find((entry) => entry.path === B_RELATED);
  assert.ok(relatedBeta);
  assert.equal(relatedBeta.title, 'Beta related notes');
  assert.equal(relatedBeta.inbound, true);
  assert.equal(relatedBeta.outbound, false);
  assert.ok(relatedBeta.sharedTargets.includes(A_GUIDE));
  assert.ok(relatedBeta.sharedTargets.includes(GRID));
  assert.ok(relatedBeta.reasons.some((reason) => reason.includes('Shares')));
  const relatedGuide = related.find((entry) => entry.path === A_GUIDE);
  assert.ok(relatedGuide);
  assert.equal(relatedGuide.inbound, true);
  assert.equal(relatedGuide.outbound, true);
  assert.deepEqual(getRelatedDocuments(graph, 'src/content/docs/unknown.mdx'), []);

  const stats = graphStats(graph);
  assert.equal(stats.pages, 7);
  assert.equal(stats.edges, 27);
  assert.equal(stats.links, 18);
  assert.equal(stats.references, 2);
  assert.equal(stats.images, 5);
  assert.equal(stats.brokenLinks, 2);
  assert.equal(stats.externalLinks, 2);
  assert.equal(stats.orphans, 2);
  assert.equal(stats.projects, 3);
  assert.equal(stats.folders, 3);
  assert.equal(stats.words, graph.nodes.reduce((sum, node) => sum + node.words, 0));
  assert.deepEqual(Object.keys(stats.byProject), ['', 'alpha', 'beta']);
  assert.deepEqual(stats.byProject.alpha, {
    pages: 3,
    words: graph.nodes.filter((node) => node.project === 'alpha').reduce((sum, node) => sum + node.words, 0),
    orphans: 1,
    brokenLinks: 0,
  });
  assert.deepEqual(stats.byProject.beta, {
    pages: 3,
    words: graph.nodes.filter((node) => node.project === 'beta').reduce((sum, node) => sum + node.words, 0),
    orphans: 1,
    brokenLinks: 2,
  });
  assert.equal(stats.byProject[''].pages, 1);

  // Query search matches titles, paths, descriptions, routes and headings (tokens are ANDed).
  const meshing = filterGraph(graph, { query: 'meshing' });
  assert.deepEqual(meshing.nodes.map((node) => node.path), [B_OVERVIEW]);
  assert.ok(meshing.edges.every((edge) => edge.source === B_OVERVIEW || edge.target === B_OVERVIEW));
  const alphaGuide = filterGraph(graph, { query: 'ALPHA guide' });
  assert.ok(alphaGuide.nodes.some((node) => node.path === A_GUIDE));
  assert.equal(filterGraph(graph, { query: 'zzz-not-found' }).nodes.length, 0);
  assert.deepEqual(filterGraph(graph, { query: 'zzz-not-found' }).edges, []);

  // Project filter keeps only in-project nodes and edges whose page target is kept.
  const alphaOnly = filterGraph(graph, { project: 'alpha' });
  assert.deepEqual(alphaOnly.nodes.map((node) => node.path).sort(), [A_GUIDE, A_INDEX, A_ORPHAN].sort());
  assert.equal(alphaOnly.edges.length, 4);
  assert.ok(alphaOnly.edges.every((edge) => alphaOnly.nodes.some((node) => node.path === edge.source)));
  assert.ok(!alphaOnly.edges.some((edge) => edge.target === B_OVERVIEW));
  assert.deepEqual(alphaOnly.externalLinks, []);

  // Folder filter includes the folder itself and subfolders.
  const betaFolder = filterGraph(graph, { folder: CONTENT + '/beta/' });
  assert.deepEqual(betaFolder.nodes.map((node) => node.path).sort(), [B_OVERVIEW, B_PROBLEM, B_RELATED].sort());
  assert.equal(betaFolder.edges.length, 10);
  assert.equal(betaFolder.externalLinks?.length, 2);

  // Edge-kind filters limit nodes to incident nodes and edges to that kind.
  const brokenOnly = filterGraph(graph, { edgeKind: 'broken' });
  assert.deepEqual(brokenOnly.nodes.map((node) => node.path), [B_PROBLEM]);
  assert.equal(brokenOnly.edges.length, 2);
  assert.ok(brokenOnly.edges.every((edge) => edge.kind === 'broken'));
  assert.deepEqual(brokenOnly.externalLinks, []);
  const imagesOnly = filterGraph(graph, { edgeKind: 'image' });
  assert.deepEqual(imagesOnly.nodes.map((node) => node.path).sort(), [A_GUIDE, A_INDEX, B_OVERVIEW, B_PROBLEM, B_RELATED].sort());
  assert.equal(imagesOnly.edges.length, 5);
  assert.ok(imagesOnly.edges.every((edge) => edge.kind === 'image'));
  assert.deepEqual(imagesOnly.externalLinks, []);
  assert.equal(filterGraph(graph, { edgeKind: 'all' }).edges.length, 27);

  // Orphans only (index/root pages excluded by definition).
  const orphans = filterGraph(graph, { orphansOnly: true });
  assert.deepEqual(orphans.nodes.map((node) => node.path), [A_ORPHAN, B_PROBLEM]);
  assert.ok(orphans.edges.every((edge) => orphans.nodes.some((node) => node.path === edge.source)));

  // Limit is applied after sorting, and edges are trimmed to the kept nodes.
  const limited = filterGraph(graph, { limit: 2 });
  assert.deepEqual(limited.nodes.map((node) => node.path), [A_GUIDE, A_INDEX]);
  assert.equal(limited.edges.length, 4);
  const empty = filterGraph(graph, { limit: 0 });
  assert.equal(empty.nodes.length, 0);
  assert.equal(empty.edges.length, 0);
  assert.deepEqual(filterGraph(graph), graph);
});

test('300-page graph build completes with consistent counts', () => {
  const pages: IntelligencePage[] = [];
  const projects = 10;
  const perProject = 30;
  for (let project = 0; project < projects; project += 1) {
    const slug = 'project-' + project;
    for (let index = 0; index < perProject; index += 1) {
      const next = (index + 1) % perProject;
      const body = [
        '## Page ' + index,
        '',
        'Read the [next page](/docs/' + slug + '/p' + next + '/) for more details.',
        '',
        index % 2 === 0 ? '![Diagram](./images/diagram.png)' : 'Plain paragraph without media.',
      ].join('\n');
      pages.push(
        at(
          slug + '/p' + index + '.mdx',
          page('title: ' + slug + ' page ' + index + '\ndescription: Synthetic page ' + index + ' of ' + slug + '.', body)
        )
      );
    }
  }
  const graph = buildDocumentGraph(pages, graphOptions({ imagePaths: [CONTENT + '/project-0/images/diagram.png'] }));
  assert.equal(graph.nodes.length, 300);
  assert.equal(graph.edges.length, 450); // 300 links + 150 images
  assert.equal(graph.edges.filter((edge) => edge.kind === 'link').length, 300);
  assert.equal(graph.edges.filter((edge) => edge.kind === 'image').length, 150);
  assert.equal(graph.edges.filter((edge) => edge.kind === 'broken').length, 0);
  assert.equal(getOrphanNodes(graph).length, 0);
  assert.ok(graph.nodes.every((node) => node.inbound === 1 && node.outbound >= 1));
  const stats = graphStats(graph);
  assert.equal(stats.pages, 300);
  assert.equal(stats.brokenLinks, 0);
  assert.equal(stats.projects, 10);
});

/* -------------------------------------------------------------- health tests */

test('healthy realistic pages produce no health issues or consistency findings', () => {
  const pages = healthyPages();
  const result = runHealthChecks(pages, graphOptions({ imagePaths: [GRID, SCHEMATIC] }));

  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.consistency, []);
  assert.deepEqual(result.duplicateContentGroups, []);
  assert.deepEqual(result.duplicateParagraphs, []);
  assert.equal(result.summary.total, 0);
  assert.equal(result.summary.errors, 0);
  assert.equal(result.summary.warnings, 0);
  assert.equal(result.summary.info, 0);
  assert.deepEqual(result.summary.byCode, {});
  assert.equal(result.summary.pages, 5);
  assert.ok(!Number.isNaN(Date.parse(result.summary.scannedAt)));
  assert.equal(result.graph.generatedAt, result.summary.scannedAt);
  assert.equal(result.graph.nodes.length, 5);
  assert.ok(result.graph.nodes.every((node) => node.issues === 0));
  assert.ok(result.graph.nodes.every((node) => node.project === 'alpha' || node.project === 'beta' || node.project === ''));
  assert.equal(nodeFor(result.graph, A_GUIDE).inbound, 3);

  const summary = healthSummary(result.issues);
  assert.deepEqual(summary, {
    total: 0,
    errors: 0,
    warnings: 0,
    info: 0,
    byCode: {},
  });
  assert.equal(severityRank('error'), 0);
  assert.equal(severityRank('warning'), 1);
  assert.equal(severityRank('info'), 2);

  // The raw MDX block in alpha/guide.mdx really is preserved verbatim by the editor round trip.
  const guidePage = pages.find((entry) => entry.path === A_GUIDE);
  assert.ok(guidePage);
  const snapshot = parsePage(guidePage.text);
  const rawBlocks = snapshot.document.content.filter((node) => node.type === 'mdxBlock');
  assert.equal(rawBlocks.length, 1);
  assert.match(String(rawBlocks[0].attrs?.source), /<CalloutCard/);
  assert.equal(serializePage({ snapshot, document: snapshot.document, meta: snapshot.meta }), guidePage.text);
});

test('missing title, description, empty page, duplicate metadata and orphans', () => {
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[Alpha](./alpha/)')),
    at(
      'alpha/index.mdx',
      page('title: Alpha home\ndescription: Alpha landing page.', '[A](./a/) [B](./b/) [C](./c/)')
    ),
    at('alpha/a.mdx', page('title: Same title\ndescription: Shared description.', 'Hello from page A.')),
    at('alpha/b.mdx', page('title: Same title\ndescription: Shared description.', 'Hello from page B.')),
    { path: CONTENT + '/alpha/c.mdx', text: '---\n---\n' },
    at('alpha/orphan.mdx', page('title: Lonely page\ndescription: Not linked from anywhere.', 'Body content without inbound links.')),
  ];
  const result = runHealthChecks(pages, graphOptions());

  assert.deepEqual(result.issues.map((issue) => issue.code).sort(), [
    'duplicate-description',
    'duplicate-description',
    'duplicate-title',
    'duplicate-title',
    'empty-page',
    'missing-description',
    'missing-title',
    'orphan-page',
  ]);
  assert.deepEqual(result.summary, {
    total: 8,
    errors: 1,
    warnings: 5,
    info: 2,
    byCode: {
      'duplicate-description': 2,
      'duplicate-title': 2,
      'empty-page': 1,
      'missing-description': 1,
      'missing-title': 1,
      'orphan-page': 1,
    },
    scannedAt: result.summary.scannedAt,
    pages: 6,
  });
  assert.equal(result.issues[0].severity, 'error');
  assert.ok(result.issues[0].code === 'missing-title');
  assert.equal(new Set(result.issues.map((issue) => issue.id)).size, result.issues.length);

  // The root index and alpha/index (which has an inbound link) are never flagged as orphans.
  const orphans = issuesWith(result.issues, 'orphan-page');
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].path, CONTENT + '/alpha/orphan.mdx');
  assert.equal(orphans[0].severity, 'warning');
  assert.ok(orphans[0].suggestion.length > 0);

  // Missing title is an error, missing description a warning; graph uses a filename fallback title.
  const missingTitle = issuesWith(result.issues, 'missing-title');
  assert.equal(missingTitle.length, 1);
  assert.equal(missingTitle[0].path, CONTENT + '/alpha/c.mdx');
  assert.equal(missingTitle[0].severity, 'error');
  assert.equal(missingTitle[0].message, 'A page needs a title.');
  assert.equal(missingTitle[0].fixable, true);
  assert.equal(missingTitle[0].fix?.kind, 'add-title');
  const missingDescription = issuesWith(result.issues, 'missing-description');
  assert.equal(missingDescription.length, 1);
  assert.equal(missingDescription[0].severity, 'warning');
  assert.equal(missingDescription[0].message, 'The page has no description.');
  assert.equal(missingDescription[0].fix?.kind, 'add-description');
  const empty = issuesWith(result.issues, 'empty-page');
  assert.equal(empty.length, 1);
  assert.equal(empty[0].path, CONTENT + '/alpha/c.mdx');
  assert.equal(empty[0].severity, 'warning');
  assert.equal(empty[0].fix?.kind, 'remove-empty-paragraph');
  assert.equal(nodeFor(result.graph, CONTENT + '/alpha/c.mdx').title, 'c');
  assert.equal(nodeFor(result.graph, CONTENT + '/alpha/c.mdx').issues, 3);

  // Duplicate titles (warning) and descriptions (info) name the other page.
  const dupTitles = issuesWith(result.issues, 'duplicate-title');
  assert.equal(dupTitles.length, 2);
  for (const issue of dupTitles) {
    assert.equal(issue.severity, 'warning');
    assert.match(issue.message, /Duplicate title "Same title"/);
    const other = issue.path.endsWith('/a.mdx') ? CONTENT + '/alpha/b.mdx' : CONTENT + '/alpha/a.mdx';
    assert.ok(issue.message.includes(other));
    assert.ok(issue.line !== undefined && issue.line >= 1);
  }
  const dupDescriptions = issuesWith(result.issues, 'duplicate-description');
  assert.equal(dupDescriptions.length, 2);
  assert.ok(dupDescriptions.every((issue) => issue.severity === 'info'));

  // Healing the fixture removes any false positives for pages untouched by the defects.
  assert.equal(issuesWith(result.issues, 'missing-title', A_INDEX).length, 0);
  assert.equal(issuesWith(result.issues, 'missing-description', A_INDEX).length, 0);
  assert.equal(issuesWith(result.issues, 'orphan-page', A_INDEX).length, 0);
  assert.equal(issuesWith(result.issues, 'orphan-page', ROOT_INDEX).length, 0);
});

test('projectSlug scopes reported issues while links and backlinks stay site-wide', () => {
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[Alpha](./alpha/)')),
    at('alpha/index.mdx', page('title: Alpha home\ndescription: Alpha landing page.', '[A](./a/)')),
    at('alpha/a.mdx', page('title: Shared title\ndescription: Shared description.', 'Alpha page body.')),
    at('beta/other.mdx', page('title: Shared title\ndescription: Shared description.', 'Beta page body.')),
  ];

  const all = runHealthChecks(pages, graphOptions());
  assert.equal(all.summary.pages, 4);
  assert.equal(issuesWith(all.issues, 'orphan-page').length, 1);
  assert.equal(issuesWith(all.issues, 'orphan-page')[0].path, CONTENT + '/beta/other.mdx');
  assert.equal(issuesWith(all.issues, 'duplicate-title').length, 2);
  assert.equal(all.graph.nodes.length, 4);

  const alpha = runHealthChecks(pages, graphOptions({ projectSlug: 'alpha' }));
  assert.equal(alpha.summary.pages, 2);
  assert.deepEqual(alpha.issues, []);
  assert.equal(alpha.graph.nodes.length, 4); // full corpus graph keeps site-wide routes
  assert.equal(nodeFor(alpha.graph, A_INDEX).inbound, 1); // link from root index still counts
  assert.equal(nodeFor(alpha.graph, CONTENT + '/alpha/a.mdx').issues, 0);
  assert.equal(nodeFor(alpha.graph, CONTENT + '/beta/other.mdx').issues, 0);

  // alpha/a.mdx is linked only from alpha/index, so the scoped view reports no false orphan.
  assert.equal(issuesWith(alpha.issues, 'orphan-page').length, 0);
});

test('invalid YAML frontmatter and non-scalar metadata are reported without crashing the scan', () => {
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[Good](./alpha/good/) [Bad](./alpha/bad/) [List](./alpha/list/) [Scalar](./alpha/scalar/)')),
    at('alpha/good.mdx', page('title: Good page\ndescription: A valid page.', 'Good body content.')),
    at(
      'alpha/bad.mdx',
      '---\ntitle: Broken page\ndescription: [unterminated\n---\n\nBroken body links to [Good](../good/).\n'
    ),
    at('alpha/list.mdx', '---\n- one\n- two\n---\n\nBody with a list frontmatter.\n'),
    at(
      'alpha/scalar.mdx',
      '---\ntitle:\n  - a\n  - b\ndescription: Fine description.\n---\n\nScalar fixture body.\n'
    ),
  ];
  const result = runHealthChecks(pages, graphOptions());

  assert.equal(result.graph.nodes.length, 5);
  assert.equal(issuesWith(result.issues, 'invalid-frontmatter', A_GUIDE).length, 0);
  assert.equal(issuesWith(result.issues, 'invalid-frontmatter').length, 3);

  // Unparseable YAML: one error, fallback text metadata keeps the clean title and body links still work.
  const badPath = CONTENT + '/alpha/bad.mdx';
  const badIssues = result.issues.filter((issue) => issue.path === badPath);
  assert.deepEqual(badIssues.map((issue) => issue.code), ['invalid-frontmatter']);
  assert.equal(badIssues[0].severity, 'error');
  assert.match(badIssues[0].message, /YAML/i);
  assert.equal(badIssues[0].line, 1);
  assert.equal(nodeFor(result.graph, badPath).title, 'Broken page');
  const badEdge = getOutgoing(result.graph, badPath).find((edge) => edge.kind === 'link');
  assert.ok(badEdge);
  assert.equal(badEdge.target, CONTENT + '/alpha/good.mdx');

  // Non-mapping frontmatter: invalid-frontmatter plus the missing title/description checks.
  const listPath = CONTENT + '/alpha/list.mdx';
  const listCodes = result.issues.filter((issue) => issue.path === listPath).map((issue) => issue.code).sort();
  assert.deepEqual(listCodes, ['invalid-frontmatter', 'missing-description', 'missing-title']);
  assert.equal(nodeFor(result.graph, listPath).title, 'list');

  // Non-scalar title: invalid-frontmatter replaces (does not duplicate) missing-title.
  const scalarPath = CONTENT + '/alpha/scalar.mdx';
  const scalarIssues = result.issues.filter((issue) => issue.path === scalarPath);
  assert.deepEqual(scalarIssues.map((issue) => issue.code), ['invalid-frontmatter']);
  assert.match(scalarIssues[0].message, /"title" must be a single text value/);
  assert.equal(scalarIssues[0].severity, 'error');
  assert.equal(nodeFor(result.graph, scalarPath).title, 'scalar');

  // Summary counts agree with the issues list and scanning never throws.
  assert.deepEqual(healthSummary(result.issues), {
    total: result.issues.length,
    errors: result.issues.filter((issue) => issue.severity === 'error').length,
    warnings: result.issues.filter((issue) => issue.severity === 'warning').length,
    info: result.issues.filter((issue) => issue.severity === 'info').length,
    byCode: result.summary.byCode,
  });
});

test('heading hierarchy checks: heading-level-1, heading-skip and duplicate heading ids', () => {
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[Headings](./alpha/headings/) [Deep](./alpha/deep/)')),
    at(
      'alpha/headings.mdx',
      page(
        'title: Heading fixture\ndescription: Heading hierarchy problems.',
        [
          '# Top heading',
          '',
          '## Section',
          '',
          '#### Deep jump',
          '',
          '## Section',
          '',
          '## Section!',
        ].join('\n')
      )
    ),
    at(
      'alpha/deep.mdx',
      page('title: Deep fixture\ndescription: First heading skips H2.', ['### Starts deep', '', 'Body text.'].join('\n'))
    ),
  ];
  const result = runHealthChecks(pages, graphOptions());
  const headingsPath = CONTENT + '/alpha/headings.mdx';
  const deepPath = CONTENT + '/alpha/deep.mdx';

  const levelOne = issuesWith(result.issues, 'heading-level-1');
  assert.equal(levelOne.length, 1);
  assert.equal(levelOne[0].path, headingsPath);
  assert.equal(levelOne[0].severity, 'warning');
  assert.equal(levelOne[0].line, 6);
  assert.equal(levelOne[0].section, 'Top heading');
  assert.match(levelOne[0].message, /Heading 1/);

  const skips = issuesWith(result.issues, 'heading-skip');
  assert.equal(skips.length, 2);
  const jump = skips.find((issue) => issue.path === headingsPath);
  const firstDeep = skips.find((issue) => issue.path === deepPath);
  assert.ok(jump && firstDeep);
  assert.equal(jump.line, 10);
  assert.equal(jump.section, 'Deep jump');
  assert.match(jump.message, /from H2 to H4/);
  assert.match(jump.suggestion, /H3/);
  assert.equal(firstDeep.line, 6);
  assert.equal(firstDeep.section, 'Starts deep');
  assert.match(firstDeep.message, /from H1 to H3/);

  const duplicates = issuesWith(result.issues, 'duplicate-heading-id');
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].path, headingsPath);
  assert.equal(duplicates[0].line, 12);
  assert.equal(duplicates[0].severity, 'warning');
  assert.match(duplicates[0].message, /Duplicate heading id "section" \(3 headings/);

  // No heading-skip for the valid H2 -> H3 jump in the healthy guide.
  const healthy = runHealthChecks(healthyPages(), graphOptions({ imagePaths: [GRID, SCHEMATIC] }));
  assert.equal(issuesWith(healthy.issues, 'heading-skip').length, 0);
  assert.equal(issuesWith(healthy.issues, 'heading-level-1').length, 0);
  assert.equal(issuesWith(healthy.issues, 'duplicate-heading-id').length, 0);
});

test('image checks: broken images depend on imagePaths; unsafe images always fail', () => {
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[Media](./alpha/a/)')),
    at(
      'alpha/a.mdx',
      page(
        'title: Media fixture\ndescription: Image health fixture.',
        [
          '## Media',
          '',
          '![Missing](./images/missing.png)',
          '',
          '![Unsafe](data:image/png;base64,AAAA)',
          '',
          '![Proto](//cdn.example.com/x.png)',
          '',
          '![Escape](../../../../../outside.png)',
        ].join('\n')
      )
    ),
  ];
  const aPath = CONTENT + '/alpha/a.mdx';
  const missingRepoPath = CONTENT + '/alpha/images/missing.png';

  // Without imagePaths: no missing-file claim; unsafe schemes and unresolvable escapes are still errors.
  const withoutList = runHealthChecks(pages, graphOptions());
  assert.equal(issuesWith(withoutList.issues, 'broken-image', aPath).length, 1);
  assert.equal(issuesWith(withoutList.issues, 'broken-image', aPath)[0].line, 14);
  assert.ok(!issuesWith(withoutList.issues, 'broken-image').some((issue) => issue.message.includes('missing.png')));
  assert.equal(issuesWith(withoutList.issues, 'unsafe-image', aPath).length, 2);
  const edge = getOutgoing(withoutList.graph, aPath).find((item) => item.kind === 'image' && item.targetRaw === './images/missing.png');
  assert.ok(edge);
  assert.equal(edge.target, missingRepoPath);
  assert.equal(edge.missing, undefined);

  // With imagePaths that omit the image: broken-image error with line/section and expected path.
  const withList = runHealthChecks(pages, graphOptions({ imagePaths: [CONTENT + '/alpha/images/other.png'] }));
  const broken = issuesWith(withList.issues, 'broken-image', aPath);
  assert.equal(broken.length, 2);
  const missing = broken.find((issue) => issue.message.includes('missing.png'));
  const escaped = broken.find((issue) => issue.message.includes('outside.png'));
  assert.ok(missing && escaped);
  assert.equal(missing.severity, 'error');
  assert.equal(missing.line, 8);
  assert.equal(missing.section, 'Media');
  assert.ok(missing.message.includes(missingRepoPath));
  assert.equal(missing.fixable, true);
  assert.equal(missing.fix?.kind, 'fix-image');
  assert.match(escaped.message, /could not be resolved to a repository path/);
  assert.equal(escaped.line, 14);
  assert.equal(escaped.section, 'Media');
  const unsafe = issuesWith(withList.issues, 'unsafe-image', aPath);
  assert.deepEqual(unsafe.map((issue) => issue.line).sort((a, b) => (a ?? 0) - (b ?? 0)), [10, 12]);
  assert.ok(unsafe.every((issue) => issue.severity === 'error' && issue.section === 'Media'));
  const missingEdge = getOutgoing(withList.graph, aPath).find((item) => item.targetRaw === './images/missing.png');
  assert.equal(missingEdge?.missing, true);

  // With the image listed, the missing-file error disappears (the escape remains unresolvable).
  const listed = runHealthChecks(pages, graphOptions({ imagePaths: [missingRepoPath] }));
  const listedBroken = issuesWith(listed.issues, 'broken-image', aPath);
  assert.equal(listedBroken.length, 1);
  assert.match(listedBroken[0].message, /outside.png/);
  assert.equal(issuesWith(listed.issues, 'unsafe-image', aPath).length, 2);
});

test('unused assets respect referenced sets and uncertain references', () => {
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[Media](./alpha/a/)')),
    at(
      'alpha/a.mdx',
      page(
        'title: Asset fixture\ndescription: Asset usage fixture.',
        [
          '![Used](./images/used.png)',
          '',
          '<img src="/images/dynamic.png" alt="Dynamic reference">',
        ].join('\n')
      )
    ),
  ];
  const used = CONTENT + '/alpha/images/used.png';
  const unused = CONTENT + '/alpha/images/unused.png';
  const uncertain = CONTENT + '/alpha/images/uncertain.png';
  const dynamic = CONTENT + '/alpha/images/dynamic.png';

  // Inventory path: only assets neither referenced nor uncertain are unused.
  const withInventory = runHealthChecks(pages, {
    ...graphOptions(),
    assetsInventory: {
      paths: [used, unused, uncertain],
      referenced: new Set([used]),
      uncertain: [{ path: uncertain, pages: [CONTENT + '/alpha/a.mdx'] }],
    },
  });
  const unusedIssues = issuesWith(withInventory.issues, 'unused-asset');
  assert.equal(unusedIssues.length, 1);
  assert.equal(unusedIssues[0].path, unused);
  assert.equal(unusedIssues[0].severity, 'info');
  assert.equal(unusedIssues[0].fixable, false);
  assert.match(unusedIssues[0].message, /not referenced/);
  assert.ok(unusedIssues[0].suggestion.length > 0);
  assert.equal(issuesWith(withInventory.issues, 'broken-image').length, 0);

  // `referenced` also accepts a plain string array.
  const arrayReferenced = runHealthChecks(pages, {
    ...graphOptions(),
    assetsInventory: { paths: [used, unused], referenced: [used] },
  });
  assert.deepEqual(issuesWith(arrayReferenced.issues, 'unused-asset').map((issue) => issue.path), [unused]);

  // imagePaths-only: confirmed references and uncertain (dynamic/absolute) references are respected.
  const withPaths = runHealthChecks(pages, graphOptions({ imagePaths: [used, unused, dynamic] }));
  const pathUnused = issuesWith(withPaths.issues, 'unused-asset');
  assert.deepEqual(pathUnused.map((issue) => issue.path), [unused]);
  assert.equal(pathUnused[0].severity, 'info');

  // Assets not inside the requested project are not reported in a scoped scan.
  const betaUnused = CONTENT + '/beta/images/unused.png';
  const scoped = runHealthChecks(pages, {
    ...graphOptions({ projectSlug: 'alpha' }),
    assetsInventory: { paths: [used, unused, betaUnused], referenced: [used] },
  });
  assert.deepEqual(issuesWith(scoped.issues, 'unused-asset').map((issue) => issue.path), [unused]);
});

test('broken and unsafe links include line and section, and validatePage issues are folded in once', () => {
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[Links](./alpha/links/)')),
    at(
      'alpha/links.mdx',
      page(
        'title: Link fixture\ndescription: Link health fixture.',
        [
          '## Links',
          '',
          'Go to the [guide](../links/) or the [missing page](./missing/).',
          '',
          'Unsafe [bad](javascript:alert(1)) and [proto](//evil.example/x) links.',
        ].join('\n')
      )
    ),
  ];
  const linksPath = CONTENT + '/alpha/links.mdx';
  const result = runHealthChecks(pages, graphOptions());

  const broken = issuesWith(result.issues, 'broken-link');
  assert.equal(broken.length, 1);
  assert.equal(broken[0].path, linksPath);
  assert.equal(broken[0].severity, 'error');
  assert.equal(broken[0].line, 8);
  assert.equal(broken[0].section, 'Links');
  assert.match(broken[0].message, /does not exist: \.\/missing\//);
  assert.equal(broken[0].fix?.kind, 'fix-link');

  const unsafe = issuesWith(result.issues, 'unsafe-link');
  assert.equal(unsafe.length, 2);
  assert.ok(unsafe.every((issue) => issue.path === linksPath && issue.line === 10 && issue.section === 'Links'));
  assert.deepEqual(unsafe.map((issue) => issue.message).sort(), [
    'Link target is empty or uses a blocked scheme: //evil.example/x',
    'Link target is empty or uses a blocked scheme: javascript:alert(1)',
  ]);
  assert.equal(issuesWith(result.issues, 'validation').length, 0);

  const brokenEdge = getOutgoing(result.graph, linksPath).filter((edge) => edge.kind === 'broken');
  assert.equal(brokenEdge.length, 1);
  assert.equal(brokenEdge[0].target, '');
  assert.equal(brokenEdge[0].targetRaw, './missing/');
  assert.equal(brokenEdge[0].line, 8);
  assert.equal(brokenEdge[0].section, 'Links');
  assert.ok(!getOutgoing(result.graph, linksPath).some((edge) => /javascript:|evil\.example/.test(edge.targetRaw)));

  // A valid self-link stays a link edge.
  const selfLink = getOutgoing(result.graph, linksPath).find((edge) => edge.kind === 'link');
  assert.ok(selfLink);
  assert.equal(selfLink.target, linksPath);
  assert.equal(nodeFor(result.graph, linksPath).inbound, 1); // self-links do not count as inbound
});

test('validatePage warnings and errors are mapped to health codes without duplicates', () => {
  const longDescription =
    'A deliberately long description that goes on and on to exceed the two hundred character limit so the metadata validator warns about search results truncating it and it keeps adding extra words such as voxels, chunks, meshing, materials, lighting, shadows and rendering so the limit is clearly exceeded.';
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[Meta](./alpha/meta/)')),
    at(
      'alpha/meta.mdx',
      page(
        'title: Meta fixture\ndescription: ' + longDescription + '\nsidebar:\n  order: 1.5',
        ['## Media', '', '![Remote](https://cdn.example.com/remote.png)', '', '![Absolute](/images/absolute.png)'].join('\n')
      )
    ),
  ];
  const metaPath = CONTENT + '/alpha/meta.mdx';
  const result = runHealthChecks(pages, graphOptions());
  const issues = result.issues.filter((issue) => issue.path === metaPath);
  assert.deepEqual(issues.map((issue) => issue.code).sort(), [
    'absolute-image',
    'description-too-long',
    'invalid-sidebar-order',
    'remote-image',
  ]);
  assert.equal(issuesWith(issues, 'description-too-long')[0].severity, 'warning');
  assert.equal(issuesWith(issues, 'description-too-long')[0].line, 3);
  assert.equal(issuesWith(issues, 'invalid-sidebar-order')[0].severity, 'error');
  assert.equal(issuesWith(issues, 'invalid-sidebar-order')[0].line, 5);
  assert.equal(issuesWith(issues, 'remote-image')[0].severity, 'warning');
  assert.equal(issuesWith(issues, 'absolute-image')[0].severity, 'warning');
  assert.equal(new Set(issues.map((issue) => issue.message)).size, issues.length);
  assert.equal(issuesWith(result.issues, 'validation').length, 0);
  // Absolute and remote images are not claimed missing even though no imagePaths were supplied.
  assert.equal(issuesWith(result.issues, 'broken-image').length, 0);
});

/* ------------------------------------------- consistency & duplicate content */

test('checkConsistency reports duplicate paragraphs, terminology, naming and version suggestions', () => {
  const longRepeated =
    'This long paragraph is intentionally repeated across both pages to exercise duplicate paragraph detection. It talks about rendering chunk meshes, scheduling uploads and caching materials for the VoxelWorld renderer in great detail so that it passes the one hundred and twenty character threshold easily.';
  const withinPage =
    'The same long paragraph also appears twice within this page, so duplicate detection must not ignore within-page repeats. This second copy is a different long paragraph that appears twice on the same page to verify that within-page repetition is reported by the consistency scan as a confirmed repeated paragraph finding.';
  const pages = [
    at(
      'alpha/one.mdx',
      page(
        'title: One\ndescription: First page.',
        [
          '## Style',
          '',
          'Contact us by email or visit our web site for frontend guides. The engine is VoxelWorld and hosted on GitHub, currently version 1.2.',
          '',
          longRepeated,
          '',
          'Inline code like `e-mail` and `Github` and `v9.9` should not count as prose.',
        ].join('\n')
      )
    ),
    at(
      'alpha/two.mdx',
      page(
        'title: Two\ndescription: Second page.',
        [
          '## Style',
          '',
          'You can also e-mail the team or use a web-site form for back-end work. The Voxelworld docs are mirrored on Github and reference v2.0.',
          '',
          longRepeated,
          '',
          withinPage,
          '',
          withinPage,
          '',
          'Short repeated text here.',
          '',
          'Short repeated text here.',
          '',
          '```text',
          'e-mail Github Voxel World v9.9 backend',
          '```',
        ].join('\n')
      )
    ),
  ];

  const findings = checkConsistency(pages, { contentRoot: CONTENT, siteBase: BASE });
  const byCode = (code: string) => findings.filter((finding) => finding.code === code);
  assert.equal(byCode('duplicate-paragraphs').length, 2);
  assert.equal(byCode('terminology').length, 2);
  assert.equal(byCode('api-naming').length, 2);
  assert.equal(byCode('version-reference').length, 1);
  assert.equal(findings.length, 7);

  // Confirmed duplicate paragraphs are warnings; everything else is an info suggestion.
  for (const finding of byCode('duplicate-paragraphs')) {
    assert.equal(finding.severity, 'warning');
    assert.equal(finding.classification, 'confirmed');
    assert.ok(finding.paths.length >= 1);
  }
  const across = byCode('duplicate-paragraphs').find((finding) => finding.paths.length === 2);
  const within = byCode('duplicate-paragraphs').find((finding) => finding.paths.length === 1);
  assert.ok(across && within);
  assert.deepEqual(across.paths, [CONTENT + '/alpha/one.mdx', CONTENT + '/alpha/two.mdx']);
  assert.equal(within.paths[0], CONTENT + '/alpha/two.mdx');
  assert.match(within.message, /2x/);
  assert.ok(!findings.some((finding) => finding.message.includes('Short repeated text')));

  for (const finding of findings.filter((entry) => entry.code !== 'duplicate-paragraphs')) {
    assert.equal(finding.severity, 'info');
    assert.equal(finding.classification, 'suggestion');
  }

  // Terminology counts ignore inline code and fenced code blocks.
  const email = byCode('terminology').find((finding) => finding.message.includes('email'));
  assert.ok(email);
  assert.match(email.message, /"email" \(1\) vs "e-mail" \(1\)/);
  assert.match(email.message, /Prefer "email"/);
  assert.deepEqual(email.paths, [CONTENT + '/alpha/one.mdx', CONTENT + '/alpha/two.mdx']);
  assert.ok(email.details?.includes(CONTENT + '/alpha/one.mdx (1)'));
  assert.ok(email.details?.includes(CONTENT + '/alpha/two.mdx (1)'));
  const website = byCode('terminology').find((finding) => finding.message.includes('web'));
  assert.ok(website);
  assert.match(website.message, /Prefer "website"/);
  assert.ok(!byCode('terminology').some((finding) => finding.message.includes('frontend')));
  assert.ok(!byCode('terminology').some((finding) => finding.message.includes('backend')));

  // Naming findings flag variants only; code fences are not prose.
  const naming = byCode('api-naming');
  assert.deepEqual(naming.map((finding) => finding.message).sort(), [
    'Naming varies: use "GitHub" instead of "Github" (1 occurrence(s) in 1 page(s)).',
    'Naming varies: use "VoxelWorld" instead of "Voxelworld" (1 occurrence(s) in 1 page(s)).',
  ]);
  assert.ok(naming.every((finding) => finding.paths.length === 1 && finding.paths[0] === CONTENT + '/alpha/two.mdx'));
  assert.ok(!findings.some((finding) => finding.message.includes('Voxel World')));

  const versions = byCode('version-reference')[0];
  assert.match(versions.message, /1\.2, 2\.0/);
  assert.deepEqual(versions.paths, [CONTENT + '/alpha/one.mdx', CONTENT + '/alpha/two.mdx']);

  // runHealthChecks exposes the same paragraph groups and findings.
  const health = runHealthChecks(pages, graphOptions());
  assert.equal(health.duplicateParagraphs.length, 2);
  const acrossGroup = health.duplicateParagraphs.find((group) => group.paths.length === 2);
  const withinGroup = health.duplicateParagraphs.find((group) => group.paths.length === 1);
  assert.ok(acrossGroup && withinGroup);
  assert.equal(acrossGroup.count, 2);
  assert.equal(acrossGroup.paths.length, 2);
  assert.equal(withinGroup.count, 2);
  assert.deepEqual(withinGroup.paths, [CONTENT + '/alpha/two.mdx']);
  assert.equal(withinGroup.occurrences.length, 2);
  assert.ok(acrossGroup.snippet.length > 50);
  assert.equal(health.consistency.length, 7);
  assert.deepEqual(
    health.consistency.map((finding) => finding.code).sort(),
    findings.map((finding) => finding.code).sort()
  );
});

test('checkConsistency stays quiet for consistent terminology, naming and versions', () => {
  const pages = [
    at(
      'alpha/a.mdx',
      page(
        'title: A\ndescription: First consistent page.',
        'Send email from the website frontend. VoxelWorld runs on GitHub, release v1.2, and the runtime is fast.\n\nShort repeated text here.'
      )
    ),
    at(
      'alpha/b.mdx',
      page(
        'title: B\ndescription: Second consistent page.',
        'Send email from the website backend. VoxelWorld runs on GitHub, release v1.2, and the runtime is fast.\n\nShort repeated text here.'
      )
    ),
  ];
  assert.deepEqual(checkConsistency(pages, { contentRoot: CONTENT, siteBase: BASE }), []);
  const health = runHealthChecks(pages, graphOptions());
  assert.deepEqual(health.consistency, []);
  assert.deepEqual(health.duplicateParagraphs, []);
  // Two pages with the same title? No: titles and descriptions differ, so no metadata duplicates.
  assert.equal(issuesWith(health.issues, 'duplicate-title').length, 0);
  assert.equal(issuesWith(health.issues, 'duplicate-description').length, 0);
});

test('runHealthChecks detects exact and near duplicate content groups but ignores short bodies', () => {
  const copyBody = [
    '## Shared copy',
    '',
    'This block is duplicated verbatim between several pages so exact duplicate detection can find it. It contains enough characters to pass the two hundred character normalized length threshold with room to spare.',
    '',
    '- Duplicate bullet one explains the same workflow steps in the same order.',
    '- Duplicate bullet two explains the same verification steps in the same order.',
  ].join('\n');
  const nearLines = [
    '## Near duplicate',
    '',
    'Near duplicate paragraph line one describes the shared workflow in detail with enough words to exceed two hundred characters overall.',
    '',
    '- Step one prepares the workspace with the shared configuration.',
    '- Step two installs the shared dependencies for the sample.',
    '- Step three builds the sample with the shared settings.',
    '- Step four runs the shared verification suite locally.',
    '- Step five publishes the shared report for review.',
    '- Step six archives the shared artifacts for later inspection.',
    '- Step seven notifies the shared review channel about results.',
    '- Step eight closes the shared checklist item after approval.',
  ];
  const pages = [
    at('alpha/copy-a.mdx', page('title: Copy A\ndescription: First copy page.', copyBody)),
    at('alpha/copy-b.mdx', page('title: Copy B\ndescription: Second copy page.', copyBody)),
    at('alpha/copy-c.mdx', page('title: Copy C\ndescription: Third copy page.', copyBody)),
    at('beta/near-a.mdx', page('title: Near A\ndescription: First near page.', nearLines.join('\n'))),
    at(
      'beta/near-b.mdx',
      page(
        'title: Near B\ndescription: Second near page.',
        ['## Near duplicate (revised)', ...nearLines.slice(1)].join('\n')
      )
    ),
    at('beta/short-a.mdx', page('title: Short A\ndescription: First short page.', 'Short identical body that is under two hundred characters.')),
    at('beta/short-b.mdx', page('title: Short B\ndescription: Second short page.', 'Short identical body that is under two hundred characters.')),
  ];
  const result = runHealthChecks(pages, graphOptions());
  const groups = result.duplicateContentGroups;
  assert.equal(groups.length, 2);
  const exact = groups.find((group) => group.kind === 'exact');
  const near = groups.find((group) => group.kind === 'near');
  assert.ok(exact && near);

  assert.equal(exact.id, 'exact-1');
  assert.deepEqual(exact.paths, [CONTENT + '/alpha/copy-a.mdx', CONTENT + '/alpha/copy-b.mdx', CONTENT + '/alpha/copy-c.mdx']);
  assert.equal(exact.similarity, 1);
  assert.ok(exact.words > 30);
  assert.match(exact.snippet, /^## Shared copy/);

  assert.equal(near.id, 'near-1');
  assert.deepEqual(near.paths, [CONTENT + '/beta/near-a.mdx', CONTENT + '/beta/near-b.mdx']);
  assert.ok(Math.abs(near.similarity - 0.818) < 0.001);
  assert.ok(near.words > 30);
  assert.match(near.snippet, /^## Near duplicate/);

  for (const group of groups) {
    assert.ok(!group.paths.some((path) => path.includes('short-')));
  }
  // Identical long paragraph inside the copied body is also reported as a repeated paragraph.
  assert.ok(result.duplicateParagraphs.some((group) => group.paths.length === 3 && group.count === 3));
});

/* ---------------------------------------------------- dependency impact tests */

test('analyzeDependencies: delete reports broken inbound links and notes orphans', () => {
  const graph = buildDocumentGraph(graphPages(), graphOptions({ imagePaths: [GRID, SCHEMATIC] }));

  const guideDelete = analyzeDependencies(graph, [A_GUIDE], 'delete');
  assert.equal(guideDelete.operation, 'delete');
  assert.deepEqual(guideDelete.paths, [A_GUIDE]);
  assert.equal(guideDelete.summary.affectedDocuments, 4);
  assert.equal(guideDelete.summary.brokenLinks, 4);
  assert.equal(guideDelete.summary.brokenImages, 0);
  assert.equal(guideDelete.summary.warnings, 0);
  assert.equal(guideDelete.safe, false);
  assert.deepEqual(guideDelete.affected.map((entry) => entry.path).sort(), [A_INDEX, B_OVERVIEW, B_PROBLEM, B_RELATED].sort());
  for (const entry of guideDelete.affected) {
    assert.equal(entry.severity, 'error');
    assert.ok(entry.reasons.some((reason) => reason.includes('will break') && reason.includes('Alpha guide')));
    assert.equal(entry.title, nodeFor(graph, entry.path).title);
  }
  const fromOverview = guideDelete.affected.find((entry) => entry.path === B_OVERVIEW);
  assert.ok(fromOverview?.reasons[0].includes('/docs/alpha/guide/'));

  const orphanDelete = analyzeDependencies(graph, [A_ORPHAN], 'delete');
  assert.equal(orphanDelete.safe, true);
  assert.equal(orphanDelete.summary.affectedDocuments, 1);
  assert.equal(orphanDelete.summary.brokenLinks, 0);
  assert.equal(orphanDelete.affected[0].path, A_ORPHAN);
  assert.equal(orphanDelete.affected[0].severity, 'info');
  assert.match(orphanDelete.affected[0].reasons[0], /orphan/);

  // Deleting alpha/index breaks six links from the root index (two), alpha/guide, beta/overview and beta/related (two).
  const indexDelete = analyzeDependencies(graph, [A_INDEX], 'delete');
  assert.equal(indexDelete.summary.brokenLinks, 6);
  assert.equal(indexDelete.summary.affectedDocuments, 4);
  assert.equal(indexDelete.safe, false);
  assert.deepEqual(indexDelete.affected.map((entry) => entry.path).sort(), [A_GUIDE, B_OVERVIEW, B_RELATED, ROOT_INDEX].sort());

  // Unknown paths do not crash and are reported as informational.
  const ghost = analyzeDependencies(graph, ['src/content/docs/alpha/ghost.mdx'], 'delete');
  assert.equal(ghost.safe, true);
  assert.equal(ghost.affected[0].severity, 'info');
  assert.match(ghost.affected[0].reasons[0], /not found|No document/);
});

test('analyzeDependencies: move and rename with and without a map', () => {
  const graph = buildDocumentGraph(graphPages(), graphOptions({ imagePaths: [GRID, SCHEMATIC] }));
  const destination = CONTENT + '/alpha/advanced/guide.mdx';
  const map = { [A_GUIDE]: destination };

  const move = analyzeDependencies(graph, [A_GUIDE], 'move', { map });
  assert.equal(move.operation, 'move');
  assert.equal(move.summary.brokenLinks, 0);
  assert.equal(move.summary.brokenImages, 0);
  assert.equal(move.safe, true);
  assert.equal(move.summary.affectedDocuments, 5);
  assert.equal(move.summary.warnings, 5);
  assert.ok(move.affected.every((entry) => entry.severity === 'warning'));
  assert.deepEqual(move.affected.map((entry) => entry.path).sort(), [A_GUIDE, A_INDEX, B_OVERVIEW, B_PROBLEM, B_RELATED].sort());
  for (const source of [A_INDEX, B_OVERVIEW, B_PROBLEM, B_RELATED]) {
    const entry = move.affected.find((item) => item.path === source);
    assert.ok(entry);
    assert.ok(entry.reasons.some((reason) => reason.includes('need rewriting to ' + destination)));
    assert.ok(entry.reasons.some((reason) => reason.includes('Alpha guide')));
  }
  const movedSelf = move.affected.find((entry) => entry.path === A_GUIDE);
  assert.ok(movedSelf);
  assert.ok(movedSelf.reasons.some((reason) => reason.includes('3 relative link(s)')));
  assert.ok(movedSelf.reasons.some((reason) => reason.includes('1 relative image reference(s)')));

  // Without a map the destination is unknown: inbound links and relative references break.
  const unmapped = analyzeDependencies(graph, [A_GUIDE], 'move');
  assert.equal(unmapped.safe, false);
  assert.equal(unmapped.summary.brokenLinks, 7);
  assert.equal(unmapped.summary.brokenImages, 1);
  assert.equal(unmapped.summary.warnings, 0);
  assert.equal(unmapped.summary.affectedDocuments, 5);
  assert.ok(unmapped.affected.every((entry) => entry.severity === 'error'));
  assert.ok(unmapped.affected.find((entry) => entry.path === A_GUIDE)?.reasons.some((reason) => reason.includes('without a destination')));

  // Rename uses the same plan logic.
  const rename = analyzeDependencies(graph, [A_GUIDE], 'rename', { map });
  assert.equal(rename.operation, 'rename');
  assert.deepEqual(rename.affected, move.affected);
  assert.equal(rename.safe, true);

  // Moving a page with no inbound links and no relative references is safe and affects nobody.
  const orphanMove = analyzeDependencies(graph, [A_ORPHAN], 'move', { map: { [A_ORPHAN]: CONTENT + '/alpha/archive/orphan.mdx' } });
  assert.equal(orphanMove.safe, true);
  assert.deepEqual(orphanMove.affected, []);
  assert.deepEqual(orphanMove.summary, { affectedDocuments: 0, brokenLinks: 0, brokenImages: 0, warnings: 0 });

  // An identity mapping is a no-op.
  const identity = analyzeDependencies(graph, [A_GUIDE], 'move', { map: { [A_GUIDE]: A_GUIDE } });
  assert.deepEqual(identity.affected, []);
  assert.equal(identity.safe, true);
});

test('analyzeDependencies: replace-asset finds image and file links across pages', () => {
  const asset = CONTENT + '/alpha/images/shot.png';
  const pages = [
    at('index.mdx', page('title: Home\ndescription: Root landing page.', '[A](./alpha/a/) [B](./alpha/b/)')),
    at(
      'alpha/a.mdx',
      page('title: Shot page\ndescription: Page with image and file link.', ['![Shot](./images/shot.png)', '', '[Download shot](./images/shot.png)'].join('\n'))
    ),
    at('alpha/b.mdx', page('title: Other page\ndescription: Another page using the shot.', '![Other](./images/shot.png)')),
    at('alpha/c.mdx', page('title: Plain page\ndescription: Page without images.', 'Plain content.')),
  ];
  // Link c from a so it is not an orphan (not relevant to the impact result, just realistic).
  const graph = buildDocumentGraph(pages, graphOptions());

  const impact = analyzeDependencies(graph, [], 'replace-asset', { assetPath: asset });
  assert.equal(impact.safe, true);
  assert.equal(impact.summary.affectedDocuments, 2);
  assert.equal(impact.summary.brokenLinks, 0);
  assert.equal(impact.summary.brokenImages, 0);
  assert.equal(impact.summary.warnings, 2);
  assert.deepEqual(impact.affected.map((entry) => entry.path).sort(), [CONTENT + '/alpha/a.mdx', CONTENT + '/alpha/b.mdx'].sort());
  for (const entry of impact.affected) {
    assert.equal(entry.severity, 'warning');
    assert.ok(entry.reasons[0].includes(asset));
    assert.ok(entry.reasons[0].includes('verify or update'));
  }
  const pageA = impact.affected.find((entry) => entry.path === CONTENT + '/alpha/a.mdx');
  assert.ok(pageA?.reasons[0].includes('via 2 reference(s)'));
  const pageB = impact.affected.find((entry) => entry.path === CONTENT + '/alpha/b.mdx');
  assert.ok(pageB?.reasons[0].includes('via 1 reference(s)'));

  // A single non-page path falls back to the asset identifier.
  const fallback = analyzeDependencies(graph, [asset], 'replace-asset');
  assert.deepEqual(fallback.affected, impact.affected);
  assert.deepEqual(fallback.paths, [asset]);

  // An unreferenced asset affects nobody.
  const none = analyzeDependencies(graph, [], 'replace-asset', { assetPath: CONTENT + '/alpha/images/nothing.png' });
  assert.deepEqual(none.affected, []);
  assert.equal(none.safe, true);
});

test('analyzeDependencies: edit-shared-content and navigation', () => {
  const pages = [
    at(
      'index.mdx',
      page(
        'title: Home\ndescription: Root landing page.',
        ['<div data-shared-block="intro"></div>', '', 'Welcome. Read [Alpha](./alpha/page/) and [Deep](./alpha/deep/child/).'].join('\n')
      )
    ),
    at(
      'alpha/page.mdx',
      page('title: Alpha page\ndescription: Page with shared block.', ['## Intro', '', '<div data-shared-block="intro"></div>', '', 'Body text.'].join('\n'))
    ),
    at('alpha/deep/child.mdx', page('title: Child page\ndescription: Nested folder page.', 'Child body.')),
    at('beta/other.mdx', page('title: Beta other\ndescription: Unrelated page.', 'Unrelated body.')),
  ];
  const graph = buildDocumentGraph(pages, graphOptions());
  const indexPath = CONTENT + '/index.mdx';
  const alphaPage = CONTENT + '/alpha/page.mdx';
  const childPage = CONTENT + '/alpha/deep/child.mdx';
  const betaOther = CONTENT + '/beta/other.mdx';

  assert.deepEqual(graph.sharedBlocks?.intro, [alphaPage, indexPath].sort((a, b) => a.localeCompare(b)));

  const shared = analyzeDependencies(graph, [], 'edit-shared-content', { blockId: 'intro' });
  assert.equal(shared.safe, true);
  assert.equal(shared.summary.affectedDocuments, 2);
  assert.equal(shared.summary.warnings, 2);
  assert.equal(shared.summary.brokenLinks, 0);
  assert.deepEqual(shared.affected.map((entry) => entry.path), [alphaPage, indexPath].sort((a, b) => a.localeCompare(b)));
  for (const entry of shared.affected) {
    assert.equal(entry.severity, 'warning');
    assert.ok(entry.reasons[0].includes('data-shared-block'));
    assert.ok(entry.reasons[0].includes('intro'));
  }

  // Missing block id falls back to page paths, and single-path block ids are accepted.
  const blockFallback = analyzeDependencies(graph, [indexPath], 'edit-shared-content', { blockId: 'missing-block' });
  assert.deepEqual(blockFallback.affected.map((entry) => entry.path), [indexPath]);
  const byPath = analyzeDependencies(graph, ['intro'], 'edit-shared-content');
  assert.deepEqual(byPath.affected, shared.affected);

  // Navigation lists pages in the folder and nested subfolders as informational.
  const nav = analyzeDependencies(graph, [CONTENT + '/alpha'], 'navigation');
  assert.equal(nav.safe, true);
  assert.equal(nav.summary.affectedDocuments, 2);
  assert.equal(nav.summary.warnings, 0);
  assert.equal(nav.summary.brokenLinks, 0);
  assert.deepEqual(nav.affected.map((entry) => entry.path), [childPage, alphaPage].sort((a, b) => a.localeCompare(b)));
  for (const entry of nav.affected) {
    assert.equal(entry.severity, 'info');
    assert.ok(entry.reasons[0].includes('navigation folder'));
    assert.ok(entry.reasons[0].includes(CONTENT + '/alpha'));
  }
  const navExtra = analyzeDependencies(graph, [], 'navigation', { folder: CONTENT + '/beta' });
  assert.deepEqual(navExtra.affected.map((entry) => entry.path), [betaOther]);
  const navNone = analyzeDependencies(graph, [CONTENT + '/missing-folder'], 'navigation');
  assert.deepEqual(navNone.affected, []);
  assert.equal(navNone.safe, true);
});
