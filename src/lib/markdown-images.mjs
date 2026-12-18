/*
 * Build-time image metadata for the documentation console.
 *
 * The WYSIWYG editor stores image width and caption in the Markdown image
 * title, for example:
 *
 *   ![Diagram](./images/diagram.png "ad:image w=60;c=The pipeline")
 *
 * Markdown titles are the only place a normal Markdown image can carry extra
 * data without leaving Astro's image pipeline (which optimises and hashes the
 * file). This rehype plugin turns that title into a styled <img> or a
 * <figure class="vw-figure"> with a <figcaption>, then removes the marker so
 * it never appears as a tooltip on the published page.
 */
const PREFIX = 'ad:image ';

function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function parseMeta(title) {
  if (typeof title !== 'string' || !title.startsWith(PREFIX)) return null;
  const body = title.slice(PREFIX.length);
  const widthMatch = /(?:^|[;\s])w=(\d+(?:\.\d+)?)/.exec(body);
  const captionMatch = /(?:^|[;\s])c=([^;]*)/.exec(body);
  const titleMatch = /(?:^|[;\s])t=([^;]*)/.exec(body);
  const alignMatch = /(?:^|[;\s])a=(left|center|right)(?=$|[;\s])/i.exec(body);
  return {
    width: widthMatch ? Math.max(1, Math.min(100, Math.round(Number(widthMatch[1])))) : null,
    caption: captionMatch ? decode(captionMatch[1]).trim() : '',
    title: titleMatch ? decode(titleMatch[1]).trim() : '',
    align: alignMatch ? alignMatch[1].toLowerCase() : '',
  };
}

function styleWithWidth(existing, width) {
  if (!width) return existing;
  const style = typeof existing === 'string' ? existing.replace(/^\s*;?\s*|\s*;?\s*$/g, '') : '';
  const kept = style
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part && !/^width\s*:/i.test(part));
  kept.push('width:' + width + '%');
  return kept.join(';');
}

function styleWithAlign(existing, align) {
  if (!align) return existing;
  const style = typeof existing === 'string' ? existing.replace(/^\s*;?\s*|\s*;?\s*$/g, '') : '';
  const kept = style
    .split(';')
    .map((part) => part.trim())
    .filter(
      (part) =>
        part &&
        !/^display\s*:/i.test(part) &&
        !/^margin-left\s*:/i.test(part) &&
        !/^margin-right\s*:/i.test(part)
    );
  if (align === 'center') kept.push('display:block', 'margin-left:auto', 'margin-right:auto');
  else if (align === 'right') kept.push('display:block', 'margin-left:auto', 'margin-right:0');
  return kept.join(';');
}

function element(tagName, properties, children) {
  return { type: 'element', tagName, properties, children };
}

function visit(node) {
  if (!node || typeof node !== 'object') return;
  if (!Array.isArray(node.children)) return;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index];
    if (!child || typeof child !== 'object') continue;
    if (child.type === 'element' && child.tagName === 'img') {
      const meta = parseMeta(child.properties && child.properties.title);
      if (meta) {
        child.properties = child.properties || {};
        delete child.properties.title;
        if (meta.title) child.properties.title = meta.title;
        if (meta.width) child.properties.style = styleWithWidth(child.properties.style, meta.width);
        if (meta.align) child.properties.style = styleWithAlign(child.properties.style, meta.align);
        if (meta.caption) {
          const caption = element('figcaption', {}, [{ type: 'text', value: meta.caption }]);
          const figureStyle = meta.align === 'center' || meta.align === 'right' ? 'text-align:' + meta.align : undefined;
          const siblings = node.children.filter((entry) => !(entry.type === 'text' && /^\s*$/.test(entry.value || '')));
          if (node.tagName === 'p' && siblings.length === 1) {
            node.tagName = 'figure';
            node.properties = {
              ...(node.properties || {}),
              className: ['vw-figure'],
              ...(figureStyle ? { style: figureStyle } : {}),
            };
            node.children = [child, caption];
          } else {
            node.children[index] = element(
              'figure',
              { className: ['vw-figure'], ...(figureStyle ? { style: figureStyle } : {}) },
              [child, caption]
            );
          }
          continue;
        }
      }
    }
    visit(child);
  }
}

/** rehype plugin: apply editor image width/caption metadata after image optimisation. */
export function docImagePlugin() {
  return (tree) => visit(tree);
}
