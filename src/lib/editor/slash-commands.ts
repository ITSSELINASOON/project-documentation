/*
 * Slash command registry (pure data + filtering + grouping).
 *
 * The DOM menu lives in src/scripts/editor/slash-menu.ts. Keeping the registry
 * here makes it unit-testable and extensible: pass extra commands to
 * filterSlashCommands/groupSlashCommands or append to SLASH_COMMANDS before
 * creating the runtime.
 *
 * Commands that would need syntax the production Starlight build does not
 * support (for example iframe/video embeds) are intentionally absent.
 */
export interface SlashCommandSpec {
  id: string;
  label: string;
  description: string;
  category: string;
  keywords: string[];
  icon: string;
}

export const SLASH_CATEGORY_ORDER = ['Blocks', 'Lists', 'Insert'];

export const SLASH_COMMANDS: SlashCommandSpec[] = [
  {
    id: 'paragraph',
    label: 'Paragraph',
    description: 'Plain text block with inline formatting.',
    category: 'Blocks',
    keywords: ['text', 'body', 'p'],
    icon: 'paragraph',
  },
  ...([1, 2, 3, 4, 5, 6] as const).map(
    (level): SlashCommandSpec => ({
      id: 'heading-' + level,
      label: 'Heading ' + level,
      description: 'Section heading, level ' + level + '.',
      category: 'Blocks',
      keywords: ['h' + level, 'title', 'section', 'heading'],
      icon: 'heading',
    })
  ),
  {
    id: 'quote',
    label: 'Quote',
    description: 'Blockquote for notes, excerpts and callouts in prose.',
    category: 'Blocks',
    keywords: ['blockquote', 'citation', 'quote'],
    icon: 'quote',
  },
  {
    id: 'divider',
    label: 'Divider',
    description: 'Horizontal rule separating sections.',
    category: 'Blocks',
    keywords: ['hr', 'rule', 'separator', 'line'],
    icon: 'divider',
  },
  {
    id: 'bullet-list',
    label: 'Bullet List',
    description: 'Unordered list with nested items.',
    category: 'Lists',
    keywords: ['ul', 'unordered', 'bullets', 'list'],
    icon: 'bulletList',
  },
  {
    id: 'numbered-list',
    label: 'Numbered List',
    description: 'Ordered list with automatic numbering.',
    category: 'Lists',
    keywords: ['ol', 'ordered', 'numbered', 'steps', 'list'],
    icon: 'orderedList',
  },
  {
    id: 'task-list',
    label: 'Task List',
    description: 'Checklist with interactive checkboxes.',
    category: 'Lists',
    keywords: ['todo', 'checkbox', 'checklist', 'tasks'],
    icon: 'taskList',
  },
  {
    id: 'code-block',
    label: 'Code Block',
    description: 'Fenced code block with language, title and line highlighting.',
    category: 'Insert',
    keywords: ['code', 'fence', 'snippet', 'pre'],
    icon: 'codeBlock',
  },
  {
    id: 'table',
    label: 'Table',
    description: 'Insert a configurable Markdown table.',
    category: 'Insert',
    keywords: ['grid', 'rows', 'columns', 'table'],
    icon: 'table',
  },
  {
    id: 'image',
    label: 'Image',
    description: 'Upload, choose from repository assets, or insert from URL.',
    category: 'Insert',
    keywords: ['picture', 'photo', 'asset', 'image', 'figure'],
    icon: 'image',
  },
  {
    id: 'callout',
    label: 'Callout',
    description: 'Starlight admonition: note, tip, caution or danger.',
    category: 'Insert',
    keywords: ['admonition', 'note', 'tip', 'caution', 'danger', 'callout'],
    icon: 'callout',
  },
  {
    id: 'link',
    label: 'Link',
    description: 'Insert or edit a link with an internal page picker.',
    category: 'Insert',
    keywords: ['url', 'href', 'anchor', 'link'],
    icon: 'link',
  },
];

/** Commands whose label/keywords/description contain the typed query. */
export function filterSlashCommands(query: string, commands: readonly SlashCommandSpec[] = SLASH_COMMANDS): SlashCommandSpec[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands.slice();
  const tokens = q.split(/\s+/).filter(Boolean);
  return commands.filter((command) => {
    const haystack = (command.label + ' ' + command.description + ' ' + command.category + ' ' + command.keywords.join(' ')).toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export interface SlashCommandGroup {
  category: string;
  items: SlashCommandSpec[];
}

export function groupSlashCommands(commands: readonly SlashCommandSpec[]): SlashCommandGroup[] {
  const groups: SlashCommandGroup[] = [];
  for (const category of SLASH_CATEGORY_ORDER) {
    const items = commands.filter((command) => command.category === category);
    if (items.length) groups.push({ category, items });
  }
  const extra = commands.filter((command) => !SLASH_CATEGORY_ORDER.includes(command.category));
  if (extra.length) groups.push({ category: extra[0].category, items: extra });
  return groups;
}
