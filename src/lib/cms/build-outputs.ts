/*
 * Astro build-time outputs driven by repository CMS configuration:
 * - expand synchronized reusable-block markers in generated HTML from
 *   `.docs-cms/blocks.json`;
 * - write static redirect pages from `.docs-cms/redirects.json`.
 *
 * Pure filesystem helper with injected logger, shared by astro.config.mjs and
 * unit tests. GitHub Pages cannot emit server-side redirects, so redirects are
 * meta-refresh + JS + canonical HTML pages; an existing generated file is never
 * overwritten. Invalid or missing CMS JSON is reported and skipped.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { CMS_PATHS } from './models.ts';
import { expandSharedBlocksInHtml, renderSharedBlockMarkdown, validateBlocksData } from './content.ts';
import { buildRedirectFiles, validateRedirectsData } from './redirects.ts';

export interface CmsBuildOutputLogger {
  warn(message: string): void;
}

export interface PublishCmsBuildOutputsOptions {
  outDir: string;
  /** Repository root containing `.docs-cms/`. Defaults to process.cwd(). */
  rootDir?: string;
  logger?: CmsBuildOutputLogger;
  /** Site base path stripped from stored internal destinations. */
  siteBase?: string;
  /** Public prefix prepended to internal redirect destinations. */
  hrefBase?: string;
}

export interface PublishCmsBuildOutputsReport {
  blocks: { blockCount: number; expandedFiles: number; error?: string };
  redirects: { total: number; written: number; skipped: number; error?: string };
}

function collectHtmlFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectHtmlFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.html')) out.push(full);
  }
  return out;
}

export function publishCmsBuildOutputs(options: PublishCmsBuildOutputsOptions): PublishCmsBuildOutputsReport {
  const outDir = resolve(options.outDir);
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const logger = options.logger ?? console;
  const report: PublishCmsBuildOutputsReport = {
    blocks: { blockCount: 0, expandedFiles: 0 },
    redirects: { total: 0, written: 0, skipped: 0 },
  };

  const blocksPath = join(rootDir, CMS_PATHS.blocks);
  if (existsSync(blocksPath)) {
    try {
      const data = validateBlocksData(JSON.parse(readFileSync(blocksPath, 'utf8')));
      report.blocks.blockCount = data.blocks.length;
      if (data.blocks.length) {
        for (const file of collectHtmlFiles(outDir)) {
          const before = readFileSync(file, 'utf8');
          if (!before.includes('data-shared-block')) continue;
          const after = expandSharedBlocksInHtml(before, data, { renderMarkdown: renderSharedBlockMarkdown });
          if (after !== before) {
            writeFileSync(file, after, 'utf8');
            report.blocks.expandedFiles += 1;
          }
        }
      }
    } catch (error) {
      report.blocks.error = error instanceof Error ? error.message : String(error);
      logger.warn('Reusable blocks were skipped: ' + report.blocks.error);
    }
  }

  const redirectsPath = join(rootDir, CMS_PATHS.redirects);
  if (existsSync(redirectsPath)) {
    try {
      const data = validateRedirectsData(JSON.parse(readFileSync(redirectsPath, 'utf8')));
      const siteBase = options.siteBase ?? '';
      const files = buildRedirectFiles(data.redirects, {
        siteBase,
        hrefBase: options.hrefBase ?? siteBase,
      });
      report.redirects.total = files.length;
      const outPrefix = outDir.endsWith(sep) ? outDir : outDir + sep;
      for (const file of files) {
        const target = resolve(outDir, file.path);
        if (!target.startsWith(outPrefix)) {
          report.redirects.skipped += 1;
          logger.warn('Redirect skipped because its output path escapes dist: ' + file.path);
          continue;
        }
        if (existsSync(target)) {
          report.redirects.skipped += 1;
          logger.warn('Redirect for /' + file.path + ' skipped because a generated page already exists there.');
          continue;
        }
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.html, 'utf8');
        report.redirects.written += 1;
      }
    } catch (error) {
      report.redirects.error = error instanceof Error ? error.message : String(error);
      logger.warn('Redirect pages were skipped: ' + report.redirects.error);
    }
  }

  return report;
}
