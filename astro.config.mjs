// @ts-check
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { unified } from '@astrojs/markdown-remark';
import { BASE, BRANCH, CONTENT_ROOT, PROJECTS_FILE, REPO, SITE } from './site.config.mjs';
import { docImagePlugin } from './src/lib/markdown-images.mjs';
import { publishCmsBuildOutputs as runCmsBuildOutputs } from './src/lib/cms/build-outputs.ts';

const FONTS =
  'https://fonts.googleapis.com/css2' +
  '?family=Bricolage+Grotesque:opsz,wght@12..96,400..700' +
  '&family=Inter:wght@400..600' +
  '&family=JetBrains+Mono:wght@400;500' +
  '&display=swap';

/**
 * One collapsed sidebar group per project, labelled from src/data/projects.json
 * and ordered by that file. The directories under src/content/docs are the source
 * of truth for what exists, so a project created in the console appears in the
 * sidebar after the next build without anyone editing this file.
 */
function projectSidebar() {
  const docsDir = new URL('./' + CONTENT_ROOT + '/', import.meta.url);
  const metaFile = new URL('./' + PROJECTS_FILE, import.meta.url);

  /** @type {Map<string, any>} */
  const meta = new Map();
  try {
    const list = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8').replace(/^\uFEFF/, '')) : [];
    if (Array.isArray(list)) {
      for (const entry of list) if (entry && entry.slug) meta.set(entry.slug, entry);
    }
  } catch {
    // A malformed projects.json must not break the build; directories still list.
  }

  const groups = readdirSync(docsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .map((slug) => ({
      slug,
      order: typeof meta.get(slug)?.order === 'number' ? meta.get(slug).order : 99,
      group: {
        label: meta.get(slug)?.name || slug,
        collapsed: true,
        items: [{ autogenerate: { directory: slug } }],
      },
    }))
    .sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug))
    .map((item) => item.group);

  return [{ label: 'All projects', link: '/' }, ...groups];
}

/**
 * The admin console is intentionally noindex and must not appear in the public
 * sitemap. Starlight always mounts @astrojs/sitemap itself, so this hook runs
 * after the build and strips the console route from the generated sitemap file.
 */
function excludeConsoleFromSitemap() {
  return {
    name: 'exclude-console-from-sitemap',
    hooks: {
      'astro:build:done': (/** @type {{ dir: URL, logger: { warn(message: string): void } }} */ { dir, logger }) => {
        const outDir = fileURLToPath(dir);
        const publicPath = (BASE.replace(/\/$/, '') + '/admin/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp('<url><loc>[^<]*' + publicPath + '</loc></url>', 'g');
        for (const name of readdirSync(outDir)) {
          if (!/^sitemap-\d+\.xml$/.test(name)) continue;
          const file = join(outDir, name);
          const before = readFileSync(file, 'utf8');
          const after = before.replace(pattern, '');
          if (after !== before) writeFileSync(file, after, 'utf8');
          if (after === before && before.includes('/admin/')) {
            logger.warn('Could not remove the console route from ' + name);
          }
        }
      },
    },
  };
}

/**
 * Phase 8/10 build outputs: expand synchronized reusable-block markers in
 * generated HTML from `.docs-cms/blocks.json`, and write static redirect pages
 * from `.docs-cms/redirects.json`. Redirects are meta-refresh + script HTML
 * pages (GitHub Pages cannot emit server-side HTTP redirects) and never
 * overwrite an existing generated page. Implementation lives in
 * `src/lib/cms/build-outputs.ts` so it can be unit-tested.
 */
function publishCmsBuildOutputs() {
  return {
    name: 'publish-cms-build-outputs',
    hooks: {
      'astro:build:done': (/** @type {{ dir: URL, logger: { warn(message: string): void } }} */ { dir, logger }) => {
        runCmsBuildOutputs({
          outDir: fileURLToPath(dir),
          rootDir: process.cwd(),
          logger,
          siteBase: BASE,
          hrefBase: SITE + BASE,
        });
      },
    },
  };
}

export default defineConfig({
  site: SITE,
  base: BASE,
  markdown: {
    // Astro 7 defaults to the Sätteri processor, which has no rehype hook. The
    // unified processor keeps the image-metadata plugin working with Astro's
    // image optimisation and Starlight's Markdown features.
    processor: unified({ rehypePlugins: [docImagePlugin] }),
  },
  integrations: [
    starlight({
      title: 'Documentation',
      description:
        'Documentation for the projects I build: reference and guides, project by project, each with its own section.',
      logo: {
        light: './src/assets/mark-light.svg',
        dark: './src/assets/mark-dark.svg',
        alt: 'Documentation',
        replacesTitle: false,
      },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/theme.css'],
      components: {
        Head: './src/components/Head.astro',
      },

      sidebar: projectSidebar(),

      lastUpdated: true,
      credits: false,
      editLink: {
        baseUrl: 'https://github.com/' + REPO + '/edit/' + BRANCH + '/',
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/' + REPO,
        },
      ],
      expressiveCode: {
        themes: ['min-light', 'min-dark'],
        styleOverrides: { borderRadius: '0.5rem' },
      },
      head: [
        { tag: 'link', attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' } },
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: true },
        },
        { tag: 'link', attrs: { rel: 'stylesheet', href: FONTS } },
        { tag: 'meta', attrs: { name: 'theme-color', content: '#1c1e24' } },
      ],
    }),
    // Registered after Starlight so its build hook runs after Starlight's sitemap.
    excludeConsoleFromSitemap(),
    publishCmsBuildOutputs(),
  ],
});
