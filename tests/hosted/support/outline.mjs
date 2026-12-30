// A page's editor format as an outline the corpus's expected pages are written in: one line per
// node, indented by depth, with only what the markup decides (node types, text, marks and the
// attributes listed below). The IDs Confluence makes up, and its own layout and size attributes,
// are left out.

/**
 * A link's target; a link to a page that doesn't exist yet as "create SPACE/Title". Newer
 * Confluence sites add `&unresolvedPageRef=true` to that link; the title itself is encoded.
 */
function target(href) {
  const missing =
    /\/wiki\/pages\/createpage\.action\?spaceKey=([^&]+)&title=([^&]+)(?:&unresolvedPageRef=true)?$/.exec(
      href,
    );
  return missing ? `create ${missing[1]}/${decodeURIComponent(missing[2])}` : href;
}

/** @param {{ type: string, attrs?: any }} mark */
function mark({ type, attrs = {} }) {
  if (type === 'link') return `link(${target(attrs.href)})`;
  if (type === 'textColor') return `color(${attrs.color})`;
  if (type === 'subsup') return attrs.type;
  return type;
}

function line(node) {
  const a = node.attrs ?? {};
  switch (node.type) {
    case 'text':
      return [`text ${JSON.stringify(node.text)}`, ...(node.marks ?? []).map(mark)].join(' ');
    case 'heading':
      return `heading ${a.level}`;
    case 'codeBlock':
      return a.language ? `codeBlock ${a.language}` : 'codeBlock';
    case 'panel':
      return `panel ${a.panelType}`;
    case 'status':
      return `status ${a.color} ${JSON.stringify(a.text)}`;
    case 'mention':
      return `mention ${a.id}`;
    case 'media':
      return a.type === 'external' ? `media ${a.url}` : `media ${a.type}`;
    case 'expand':
      return `expand ${JSON.stringify(a.title)}`;
    case 'extension':
    case 'inlineExtension':
    case 'bodiedExtension': {
      const key = a.parameters?.macroParams?.key?.value;
      return [node.type, a.extensionKey, ...(key ? [`key=${key}`] : [])].join(' ');
    }
    case 'orderedList':
      return a.order && a.order !== 1 ? `orderedList ${a.order}` : 'orderedList';
    default:
      return node.type;
  }
}

/** The outline of an editor-format document, as lines. */
export function outline(doc) {
  const lines = [];
  const visit = (node, depth) => {
    lines.push(`${'  '.repeat(depth)}${line(node)}`);
    for (const child of node.content ?? []) visit(child, depth + 1);
  };
  for (const node of doc?.content ?? []) visit(node, 0);
  return lines;
}
