/*
 * Project metadata, merged from src/data/projects.json and the directories that
 * actually exist under src/content/docs. Both the hub page and the per-project
 * theme read from here, so adding a project never means editing a page.
 */

import data from '../data/projects.json';
import { FALLBACK_ACCENT, FALLBACK_ACCENT_LIGHT, safeAccent } from './project-meta';

export interface Project {
  slug: string;
  name: string;
  description: string;
  accent: string;
  accentLight: string;
  order: number;
  pages: number;
}

const files = import.meta.glob('/src/content/docs/**/*.mdx');
const counts = new Map<string, number>();
for (const key of Object.keys(files)) {
  const segments = key.replace('/src/content/docs/', '').split('/');
  if (segments.length < 2) continue;
  counts.set(segments[0], (counts.get(segments[0]) || 0) + 1);
}

function prettify(slug: string): string {
  return slug
    .split('-')
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
    .join(' ');
}

const declared = (Array.isArray(data) ? data : []) as Partial<Project>[];
const bySlug = new Map<string, Partial<Project>>();
for (const entry of declared) {
  if (entry && typeof entry.slug === 'string') bySlug.set(entry.slug, entry);
}

const slugs = new Set<string>([...counts.keys(), ...bySlug.keys()]);

export const projects: Project[] = [...slugs]
  .map((slug) => {
    const entry = bySlug.get(slug) || {};
    return {
      slug,
      name: entry.name || prettify(slug),
      description: entry.description || '',
      accent: safeAccent(entry.accent, FALLBACK_ACCENT),
      accentLight: safeAccent(entry.accentLight, FALLBACK_ACCENT_LIGHT),
      order: typeof entry.order === 'number' ? entry.order : 99,
      pages: counts.get(slug) || 0,
    };
  })
  .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));

/** Project that owns a Starlight route id ("voxelworld/blocks"), if any. */
export function projectOf(routeId: string): Project | undefined {
  const slug = (routeId || '').split('/')[0];
  return slug ? projects.find((project) => project.slug === slug) : undefined;
}
