// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

const FONTS =
  'https://fonts.googleapis.com/css2' +
  '?family=Bricolage+Grotesque:opsz,wght@12..96,400..700' +
  '&family=Inter:wght@400..600' +
  '&family=JetBrains+Mono:wght@400;500' +
  '&display=swap';

export default defineConfig({
  site: 'https://itsselinasoon.github.io',
  base: '/voxelworld-docs',
  integrations: [
    starlight({
      title: 'Voxel World',
      description:
        'Documentation for the Voxel World Luau module: a chunked voxel data layer for Roblox that stores, edits, queries, raycasts, meshes and exports block worlds.',
      logo: {
        light: './src/assets/mark-light.svg',
        dark: './src/assets/mark-dark.svg',
        alt: 'Voxel World',
        replacesTitle: false,
      },
      favicon: '/favicon.svg',
      customCss: ['./src/styles/theme.css'],

      // Navigation is generated from the content folder, so pages created in
      // the /admin dashboard appear automatically. Ordering comes from each
      // page's sidebar.order frontmatter.
      sidebar: [{ autogenerate: { directory: '' } }],

      lastUpdated: true,
      credits: false,
      editLink: {
        baseUrl: 'https://github.com/ITSSELINASOON/voxelworld-docs/edit/main/',
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/ITSSELINASOON/voxelworld-docs',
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
        { tag: 'meta', attrs: { name: 'theme-color', content: '#0b0e0c' } },
      ],
    }),
  ],
});
