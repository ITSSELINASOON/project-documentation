/*
 * Inline icons for the toolbar. These are static markup only; never feed a page
 * value into them.
 */

const svg = (body: string): string =>
  '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
  body +
  '</svg>';

const ICONS: Record<string, string> = {
  undo: svg('<path d="M3.5 7.5 2 6l1.5-1.5"/><path d="M2 6h7a4 4 0 0 1 0 8H5"/>'),
  redo: svg('<path d="M12.5 7.5 14 6l-1.5-1.5"/><path d="M14 6H7a4 4 0 0 0 0 8h4"/>'),
  bold: svg('<path d="M5 3h4a2.5 2.5 0 0 1 0 5H5zM5 8h4.5a2.5 2.5 0 0 1 0 5H5z" stroke-width="1.7"/>'),
  italic: svg('<path d="M6.5 3h5M4.5 13h5M9.5 3l-3 10"/>'),
  underline: svg('<path d="M5 3v5a3 3 0 0 0 6 0V3M4 14h8"/>'),
  strike: svg('<path d="M4 4.5c0-1 1.3-1.8 3-1.8s3 .8 3 1.8M4.5 11.5c.3 1 1.4 1.6 3 1.6 1.8 0 3-.7 3-1.7"/><path d="M2.5 8h11"/>'),
  code: svg('<path d="M6 4 2.5 8 6 12M10 4l3.5 4L10 12"/>'),
  color: svg('<path d="M4 11.5 8 3l4 8.5"/><path d="M5.3 9h5.4"/><path d="M11.5 12.5c0 .8.6 1.5 1.3 1.5s1.2-.7 1.2-1.5c0-.9-1.2-2.3-1.2-2.3s-1.3 1.4-1.3 2.3z"/>'),
  alignLeft: svg('<path d="M3 4h10M3 8h6M3 12h8"/>'),
  alignCenter: svg('<path d="M3 4h10M5 8h6M4 12h8"/>'),
  alignRight: svg('<path d="M3 4h10M7 8h6M5 12h8"/>'),
  bulletList: svg('<circle cx="3.5" cy="4" r="0.9" fill="currentColor" stroke="none"/><circle cx="3.5" cy="8" r="0.9" fill="currentColor" stroke="none"/><circle cx="3.5" cy="12" r="0.9" fill="currentColor" stroke="none"/><path d="M6.5 4h7M6.5 8h7M6.5 12h7"/>'),
  orderedList: svg('<path d="M3 4h1v3M2.6 7.5H4.5M2.8 11.5c.4-.6 1.7-.7 1.7.2 0 .8-1.7.9-1.7 1.8h1.9"/><path d="M6.5 4h7M6.5 8h7M6.5 12h7"/>'),
  taskList: svg('<path d="m2.5 4.5 1.4 1.4 2.3-2.7"/><path d="m2.5 10.5 1.4 1.4 2.3-2.7"/><path d="M9 4.5h4.5M9 10.5h4.5"/>'),
  sink: svg('<path d="M8 2v7"/><path d="m5 6 3 3 3-3"/><path d="M3 13h10"/>'),
  lift: svg('<path d="M8 10V3"/><path d="m5 6 3-3 3 3"/><path d="M3 13h10"/>'),
  link: svg('<path d="M6.7 9.3a2.6 2.6 0 0 0 3.7 0l2-2a2.6 2.6 0 0 0-3.7-3.7l-1 1"/><path d="M9.3 6.7a2.6 2.6 0 0 0-3.7 0l-2 2a2.6 2.6 0 0 0 3.7 3.7l1-1"/>'),
  image: svg('<rect x="2.5" y="3" width="11" height="10" rx="1.2"/><circle cx="6" cy="6.5" r="1.1"/><path d="M3 11.5 6.5 8l2 2 1.7-1.7L13.5 11.5"/>'),
  table: svg('<rect x="2.5" y="3" width="11" height="10" rx="1"/><path d="M2.5 6.5h11M2.5 9.5h11M6.5 3v10M10 3v10"/>'),
  codeBlock: svg('<rect x="2" y="3" width="12" height="10" rx="1.4"/><path d="M6 6.5 4.2 8 6 9.5M10 6.5 11.8 8 10 9.5"/>'),
  callout: svg('<rect x="2.5" y="3" width="11" height="10" rx="1.4"/><path d="M8 6v3.2"/><circle cx="8" cy="10.8" r="0.55" fill="currentColor" stroke="none"/>'),
  divider: svg('<path d="M2.5 8h11"/><path d="M4 4.5h8M4 11.5h8" opacity="0.45"/>'),
  clear: svg('<path d="M4 12 10.5 3M7.5 3H13M9 9l3.5 3"/><path d="M2.5 13.5h11"/>'),
  plus: svg('<path d="M8 3v10M3 8h10"/>'),
  rowAbove: svg('<path d="M2.5 4h11M2.5 7h11M2.5 10.5h11M2.5 14h11" opacity="0.45"/><path d="M8 4v6M5.5 7.5 8 10l2.5-2.5"/>'),
  rowBelow: svg('<path d="M2.5 2h11M2.5 6h11M2.5 9h11M2.5 12h11" opacity="0.45"/><path d="M8 9V3.5M5.5 6 8 8.5 10.5 6"/>'),
  colLeft: svg('<path d="M4 2.5v11M7 2.5v11M10.5 2.5v11M14 2.5v11" opacity="0.45"/><path d="M4 8h6M7.5 5.5 10 8l-2.5 2.5"/>'),
  colRight: svg('<path d="M2 2.5v11M6 2.5v11M9 2.5v11M12 2.5v11" opacity="0.45"/><path d="M9 8H3.5M6 5.5 8.5 8 6 10.5"/>'),
  trash: svg('<path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/><path d="M6.7 7v3.8M9.3 7v3.8" opacity="0.7"/>'),
  headerRow: svg('<rect x="2.5" y="3" width="11" height="10" rx="1"/><path d="M2.5 6.5h11"/><path d="M2.5 4.7h11" stroke-width="2.2"/>'),
  avantRow: svg('<path d="M3 4.5 5.5 2 8 4.5M3 11.5 5.5 14 8 11.5M11 4h2.5M11 8h2.5M11 12h2.5"/>'),
  highlight: svg('<path d="M3 12.5 4 9l6.5-6.5 3 3L7 12l-4 .5z"/><path d="M9.5 3.5 12.5 6.5"/><path d="M2.5 14h6" opacity="0.6"/>'),
  superscript: svg('<path d="M2.5 11.5 6.5 6l4 5.5M4 9.5h5"/><path d="M11.5 6.5c.2-.8 2.3-.9 2.3.3 0 .9-2.3 1.2-2.3 2.7h2.5"/>'),
  subscript: svg('<path d="M2.5 5 6.5 10.5 10.5 5M4 7.2h5"/><path d="M11.5 10.3c.2-.8 2.3-.9 2.3.3 0 .9-2.3 1.2-2.3 2.7h2.5"/>'),
  paragraph: svg('<path d="M4 4h8M4 8h8M4 12h5"/>'),
  heading: svg('<path d="M3.5 3v10M10.5 3v10M3.5 8h7"/><path d="M12.5 8h1.2v5M12.5 13h2.4"/>'),
  quote: svg('<path d="M3.5 5.5h3v3h-2c0 1 .5 1.8 1.8 2M9.5 5.5h3v3h-2c0 1 .5 1.8 1.8 2" transform="translate(0 -1)"/>'),
  copy: svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M10.5 5.5V4a1 1 0 0 0-1-1h-5a1 1 0 0 0-1 1v5a1 1 0 0 0 1 1h1.5"/>'),
  outline: svg('<path d="M2.5 4h2M6.5 4h7M4.5 8h2M8.5 8h5M4.5 12h2M8.5 12h5" /><path d="M4.5 4v8" opacity="0.55"/>'),
  inspector: svg('<rect x="2.5" y="2.5" width="11" height="11" rx="1.2"/><path d="M9.5 2.5v11"/><path d="M4.5 5.5h3M4.5 8h3M11 5.5h1M11 8h1"/>'),
  search: svg('<circle cx="7" cy="7" r="4"/><path d="m10 10 3.5 3.5"/>'),
  help: svg('<circle cx="8" cy="8" r="5.8"/><path d="M6.2 6.2a1.8 1.8 0 1 1 2.6 1.6c-.5.3-.8.6-.8 1.2"/><circle cx="8" cy="11.2" r="0.5" fill="currentColor" stroke="none"/>'),
  chevronDown: svg('<path d="m4 6 4 4 4-4"/>'),
  more: svg('<circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none"/>'),
  external: svg('<path d="M9 3h4v4M13 3 7.5 8.5"/><path d="M11.5 9.5V12a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H6"/>'),
};

export type IconName = keyof typeof ICONS;

export function iconSvg(name: IconName): string {
  return ICONS[name] ?? '';
}
