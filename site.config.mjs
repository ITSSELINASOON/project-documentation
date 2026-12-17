/*
 * Single source of truth for the deployed site's identity.
 *
 * Imported by astro.config.mjs (build), src/pages/admin.astro and the console
 * script (browser), the e2e suite and Node tests. Changing the repository name
 * or the Pages base path should only require editing this file.
 */
export const SITE = 'https://itsselinasoon.github.io';
export const BASE = '/project-documentation';
export const REPO = 'ITSSELINASOON/project-documentation';
export const BRANCH = 'main';
export const CONTENT_ROOT = 'src/content/docs';
export const PROJECTS_FILE = 'src/data/projects.json';
export const PRESETS_FILE = 'src/data/presets.json';

export const SITE_BASE = BASE;
export const REPO_URL = 'https://github.com/' + REPO;
export const REPO_BRANCH_URL = REPO_URL + '/tree/' + BRANCH;
export const ACTIONS_URL = REPO_URL + '/actions/workflows/deploy.yml';
export const SITEMAP_URL = SITE + BASE + '/sitemap-index.xml';

/** Runtime configuration handed to start() in the console page. */
export const CONSOLE_CONFIG = Object.freeze({
  repo: REPO,
  branch: BRANCH,
  contentRoot: CONTENT_ROOT,
  projectsFile: PROJECTS_FILE,
  presetsFile: PRESETS_FILE,
  siteBase: SITE_BASE,
});
