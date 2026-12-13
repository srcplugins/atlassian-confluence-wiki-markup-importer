// The app's passes around Confluence's own wiki markup converter (spec, Behavior and limits). The
// converter decides what wiki markup means; these passes only keep it from failing on the whole
// page and put back what it drops:
// 1. `prepareWiki`: control characters removed, macros the importer doesn't keep escaped to text
//    (one unknown macro makes Confluence refuse the whole page), a blank line before a block that
//    directly follows a list (Confluence would nest the block into the last list item), and user
//    mentions swapped for placeholder words.
// 2. `patchStorage`, on the converter's storage format: strikethrough and underline as elements
//    Confluence keeps in the editor format, the code language under its name, attachments as
//    visible placeholders, anchor links as links, and the mentions put back.
// 3. `finishAdf`, on the editor format: code blocks without the markup's line breaks around them,
//    anything Confluence marks as unsupported turned into text, and, should the first pass miss a
//    spelling, a macro the importer doesn't keep turned back into its tag as text.
// Every change that loses content is counted in the report. Code and noformat bodies are never
// changed.
import { createHash, randomInt } from 'node:crypto';
import { isRecord } from './shared/response.mjs';
import { reportLimit } from './client';

/** Markup over this many bytes of UTF-8 is refused, so the create request fits Forge's 500 KB. */
export const markupLimit = 400 * 1024;
/**
 * A converted page is refused when it takes more than this many bytes in the create request, where
 * it is a JSON string inside JSON (each quote escaped): Confluence refuses a request over 5 MB.
 */
export const adfLimit = 4.5 * 1024 * 1024;
export const titleLimit = 255;

/**
 * Macros the importer keeps, each measured to become a native editor node or a core Confluence
 * macro (spec, Behavior and limits). Every other macro is kept as text and reported.
 */
const keptMacros = new Set([
  'code',
  'noformat',
  'panel',
  'info',
  'note',
  'warning',
  'tip',
  'quote',
  'color',
  'status',
  'expand',
  'toc',
  'anchor',
  'jira',
  'children',
  'section',
  'column',
  'excerpt',
  'details',
]);
// Macros that start a block, so a blank line goes before one that directly follows a list. Not code
// or noformat: Confluence nests those in the list item and the list goes on (measured).
const blockMacros = new Set([
  'panel',
  'info',
  'note',
  'warning',
  'tip',
  'quote',
  'expand',
  'toc',
  'children',
  'section',
  'excerpt',
  'details',
]);
const verbatim = new Set(['code', 'noformat']);

// `more`: how many items past the report's limit, the last item when there are that many.
type ReportKind = 'macro' | 'attachment' | 'username' | 'unsupported' | 'more';
/** One thing that didn't convert as written, and how often. The report never blocks the import. */
export interface ReportItem {
  kind: ReportKind;
  name: string;
  count: number;
}

class Report {
  private items = new Map<string, ReportItem>();
  add(kind: ReportKind, name: string) {
    const key = `${kind}\u0000${name}`;
    const item = this.items.get(key);
    if (item) item.count++;
    else this.items.set(key, { kind, name: name.slice(0, 255), count: 1 });
  }
  merge(items: ReportItem[]) {
    for (const item of items) for (let i = 0; i < item.count; i++) this.add(item.kind, item.name);
  }
  list() {
    return [...this.items.values()];
  }
}

/** A mention placeholder: the account mention, or the text shown for a user name. */
interface Mention {
  token: string;
  accountId?: string;
  text: string;
  original: string;
}

export interface PreparedWiki {
  wiki: string;
  mentions: Mention[];
  report: ReportItem[];
}

/** The markup's size in bytes of UTF-8. */
export const byteLength = (text: string) => new TextEncoder().encode(text).length;

const accountId = /^[\w:-]{1,128}$/;
const listItem = /^\s*[*#-]+\s/;
const blockStart = /^\s*(?:h[1-6]\.\s|bq\.\s|\|\||\||-{4,}\s*$)/;

function isBlockLine(line: string) {
  if (blockStart.test(line)) return true;
  const name = /^\s*\{([a-zA-Z][\w-]*)/.exec(line)?.[1];
  return name !== undefined && blockMacros.has(name.toLowerCase());
}

/**
 * A placeholder prefix the markup doesn't contain, so a placeholder can't match the user's text: a
 * fixed length of random letters, drawn again in the unlikely case the markup holds it. No letter
 * after the first is a W, so a prefix can't start inside the text before a placeholder.
 */
function tokenPrefix(markup: string) {
  const letters = 'ABCDEFGHJKLMNPQRSTUVXYZ';
  for (;;) {
    const prefix = `WMI${Array.from({ length: 10 }, () => letters[randomInt(letters.length)]).join('')}`;
    if (!markup.includes(prefix)) return prefix;
  }
}

/** Whether the character at `index` follows an odd number of backslashes. */
function isEscaped(text: string, index: number) {
  let slashes = 0;
  while (index - slashes > 0 && text[index - slashes - 1] === '\\') slashes++;
  return slashes % 2 === 1;
}

interface Tag {
  start: number;
  /** Just after the tag's closing brace. */
  end: number;
  name: string;
}

// What Confluence's converter takes for a macro tag, as measured: `{`, a name of anything but
// braces and colons (spaces, quotes, dots and line breaks included), then `}`, or `:` and
// parameters up to the brace that closes the tag; parameters may hold balanced braces, and an
// escaped brace in them is text. It doesn't take a blank name, a name starting with one of
// `-_$*~^+?`, a brace escaped by an odd number of backslashes, or the second brace of `{{`
// (monospace); the brace after an escaped one, and the third of `{{{`, is a tag again, except when
// its tag ends in `}}`: `\{{name}}` is monospace.
/** Reads the tag starting at any index of `text`, after one linear pass over its braces. */
function tagReader(text: string) {
  const length = text.length;
  const closing = new Int32Array(length).fill(-1);
  const opens = new Uint8Array(length);
  // The brace right after an escaped `{`.
  const afterEscaped = new Uint8Array(length);
  const stack: number[] = [];
  // Unescaped opening braces right before this one: an odd count makes it the second of `{{`.
  let run = 0;
  let slashes = 0;
  for (let i = 0; i < length; i++) {
    const char = text[i];
    if (char === '\\') {
      slashes++;
      run = 0;
      continue;
    }
    const escaped = slashes % 2 === 1;
    slashes = 0;
    if (char === '{' && escaped && text[i + 1] === '{') afterEscaped[i + 1] = 1;
    if (char === '{' && !escaped) {
      if (run % 2 === 0) opens[i] = 1;
      run++;
      stack.push(i);
      continue;
    }
    run = 0;
    if (char === '}' && !escaped && stack.length) closing[stack.pop() as number] = i;
  }
  return (start: number): Tag | null => {
    if (!opens[start]) return null;
    let at = start + 1;
    while (at < length && text[at] !== '{' && text[at] !== '}' && text[at] !== ':') at++;
    const name = text.slice(start + 1, at);
    if (!name.trim() || /^[-_$*~^+?]/.test(name)) return null;
    const close = closing[start] ?? -1;
    if (text[at] === '}' ? close !== at : text[at] !== ':' || close === -1) return null;
    if (afterEscaped[start] && text[close + 1] === '}') return null;
    return { start, end: close + 1, name };
  };
}
/** The name as the report shows it. */
const macroName = (name: string) => name.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 64);

/**
 * The markup split into code and noformat blocks (verbatim, opening and closing tags included) and
 * the text between them. A closer behind a backslash doesn't end a block. An unclosed opening tag
 * starts no block: Confluence makes it an empty code block and reads the rest as markup (measured).
 */
function segments(text: string) {
  const parts: { verbatim: boolean; text: string }[] = [];
  const read = tagReader(text);
  // For each block name, where the search for a closer last found none: none comes after.
  const noCloser = new Map<string, number>();
  const closer = (name: string, from: number) => {
    if (from >= (noCloser.get(name) ?? Infinity)) return -1;
    const pattern = new RegExp(`\\{${name}\\}`, 'gi');
    pattern.lastIndex = from;
    for (let found = pattern.exec(text); found; found = pattern.exec(text))
      if (!isEscaped(text, found.index)) return found.index + found[0].length;
    noCloser.set(name, from);
    return -1;
  };
  let at = 0;
  for (let i = text.indexOf('{'); i !== -1; i = text.indexOf('{', i + 1)) {
    const tag = read(i);
    if (!tag) continue;
    const name = tag.name.toLowerCase();
    const stop = verbatim.has(name) ? closer(name, tag.end) : -1;
    if (stop === -1) {
      i = tag.end - 1;
      continue;
    }
    if (i > at) parts.push({ verbatim: false, text: text.slice(at, i) });
    parts.push({ verbatim: true, text: text.slice(i, stop) });
    at = stop;
    i = stop - 1;
  }
  if (at < text.length) parts.push({ verbatim: false, text: text.slice(at) });
  return parts;
}

/**
 * Every macro tag not on the kept list behind a backslash, and counted. A kept tag's parameters are
 * left as written; an escaped tag's are read on, since a tag inside them is live once it is text.
 */
function escapeMacros(text: string, report: Report) {
  const read = tagReader(text);
  let out = '';
  let at = 0;
  for (let i = text.indexOf('{'); i !== -1; i = text.indexOf('{', i + 1)) {
    const tag = read(i);
    if (!tag) continue;
    if (keptMacros.has(tag.name.toLowerCase())) {
      i = tag.end - 1;
      continue;
    }
    report.add('macro', macroName(tag.name));
    out += `${text.slice(at, i)}\\`;
    at = i;
  }
  return out + text.slice(at);
}

/**
 * A blank line before each block line that directly follows a list. Not before a code or noformat
 * block, which Confluence nests in the list item and the list goes on after (measured), nor before
 * a table row after a list line that ends a table cell, which keeps the table whole (measured).
 */
function separateBlocks(text: string) {
  let list = false;
  let lineStart = true;
  // The last list line ended with `|`: the list was in a table cell.
  let inCell = false;
  return segments(text)
    .map(({ verbatim: code, text: part }) => {
      if (code) {
        lineStart = part.endsWith('\n');
        return part;
      }
      const lines = part.split('\n');
      const out = lines.map((line, i) => {
        if (i === 0 && !lineStart) return line;
        // After the part's last line break: the line goes on in the next part.
        if (i === lines.length - 1 && line === '') return line;
        const blank = list && isBlockLine(line) && !(inCell && line.trimStart().startsWith('|'));
        list = listItem.test(line) || (list && !blank && line.trim() !== '' && !isBlockLine(line));
        inCell = list && line.trimEnd().endsWith('|');
        return blank ? `\n${line}` : line;
      });
      lineStart = part.endsWith('\n');
      return out.join('\n');
    })
    .join('');
}

/** Pass 1, on the markup itself. */
export function prepareWiki(markup: string): PreparedWiki {
  // NUL and other control characters can't be stored in a page; tabs and line breaks stay.
  const text = separateBlocks(
    markup
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex -- removing control characters is the point
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''),
  );
  const report = new Report();
  const mentions: Mention[] = [];
  const prefix = tokenPrefix(text);
  const mention = (whole: string, inner: string) => {
    const token = `${prefix}${mentions.length}X`;
    const id = /^accountid:(.+)$/i.exec(inner)?.[1];
    if (id !== undefined && accountId.test(id))
      mentions.push({ token, accountId: id, text: '', original: whole });
    else {
      mentions.push({ token, text: `@${inner}`, original: whole });
      report.add('username', inner.trim() ? inner : '(blank)');
    }
    return token;
  };
  // Mentions first, so a user name is shown as written, braces included.
  const wiki = segments(text)
    .map(({ verbatim: code, text: part }) =>
      code
        ? part
        : escapeMacros(
            part.replace(/\[~([^\]\n|]{1,255})\]/g, (whole, inner: string) =>
              mention(whole, inner),
            ),
            report,
          ),
    )
    .join('');
  return { wiki, mentions, report: report.list() };
}

const xml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unxml = (value: string) =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');

// Code bodies and plain link texts are CDATA. The second pass sets each one aside behind a marker
// (a control character, which neither the markup after the first pass nor XML can hold), so no
// rewrite can reach into one or match across one, and puts them back at the end.
const marker = '\u0001';
const maskedBody = String.raw`\u0001(\d+)\u0001`;
const masked = new RegExp(maskedBody, 'g');

/**
 * Each `<span style="…">` the converter writes for a mark, and its own `</span>`, replaced by the
 * mark's element; a span without its `</span>` is left alone. The tags are paired with a stack, so
 * nesting depth costs no recursion.
 */
function rewriteSpans(storage: string, marks: Record<string, [string, string]>) {
  const tags = [...storage.matchAll(/<span\b[^>]*>|<\/span>/g)];
  const replaced = new Map<number, string>();
  const open: number[] = [];
  tags.forEach((tag, i) => {
    if (tag[0] !== '</span>') return void open.push(i);
    const opener = open.pop();
    if (opener === undefined) return;
    const style = /^<span style="([^"]*)">$/.exec(tags[opener]?.[0] ?? '')?.[1];
    const mark = style === undefined ? undefined : marks[style];
    if (!mark) return;
    replaced.set(opener, mark[0]);
    replaced.set(i, mark[1]);
  });
  let at = 0;
  let out = '';
  tags.forEach((tag, i) => {
    const replacement = replaced.get(i);
    if (replacement === undefined) return;
    out += storage.slice(at, tag.index) + replacement;
    at = tag.index + tag[0].length;
  });
  return out + storage.slice(at);
}

// Nothing in an attachment's element may start another image or link.
const inside = String.raw`(?:(?!<\/?ac:(?:image|link)\b)[\s\S])*?`;
const attachment = String.raw`<ri:attachment ri:filename="([^"]*)"[^>]*?(?:\/>|>${inside}<\/ri:attachment>)`;
const imageAttachment = new RegExp(
  String.raw`<ac:image\b[^>]*>\s*${attachment}\s*<\/ac:image>`,
  'g',
);
const linkBody = String.raw`(?:<ac:link-body>(${inside})<\/ac:link-body>|<ac:plain-text-link-body>${maskedBody}<\/ac:plain-text-link-body>)?`;
const linkAttachment = new RegExp(
  String.raw`<ac:link\b[^>]*>\s*${attachment}\s*${linkBody}\s*<\/ac:link>`,
  'g',
);
const anchorLink = new RegExp(String.raw`<ac:link ac:anchor="([^"]*)">${linkBody}<\/ac:link>`, 'g');
// A macro's parameters before its body. The converter writes a wiki macro's first, unnamed
// parameter (`{code:sql}`, `{expand:Details}`, `{jira:KEY-1}`) without a name, which the editor
// format drops or the macro ignores.
const unnamed: Record<string, string> = { code: 'language', expand: 'title', jira: 'key' };
const macroParameters =
  /(<ac:structured-macro ac:name="(code|expand|jira)"[^>]*>)((?:<ac:parameter ac:name="[^"]*">[^<]*<\/ac:parameter>)*)/g;
// Elements whose text is a value, not page content: a mention there gets its markup back.
const valueElement = /^<(\/?)(ac:parameter|ac:link-body)\b[^>]*?(\/?)>$/;

/** Pass 2, on the converter's storage format. */
export function patchStorage(storage: string, mentions: Mention[]) {
  const report = new Report();
  const bodies: string[] = [];
  let out = storage.replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>/g,
    (_, body: string) => `${marker}${bodies.push(body) - 1}${marker}`,
  );
  const body = (index: string | undefined) => (index === undefined ? undefined : bodies[+index]);
  out = rewriteSpans(out, {
    'text-decoration: line-through; ': ['<s>', '</s>'],
    'text-decoration: underline; ': ['<u>', '</u>'],
  });
  out = out.replace(macroParameters, (_, open: string, macro: string, parameters: string) => {
    const name = unnamed[macro] ?? '';
    return parameters.includes(`<ac:parameter ac:name="${name}">`)
      ? open + parameters
      : open + parameters.replace('<ac:parameter ac:name="">', `<ac:parameter ac:name="${name}">`);
  });
  const placeholder = (file: string) => {
    const name = unxml(file);
    report.add('attachment', name);
    return xml(`[attachment: ${name}]`);
  };
  out = out.replace(imageAttachment, (_, file: string) => placeholder(file));
  // A link's own text stays, before the placeholder.
  out = out.replace(linkAttachment, (_, file: string, rich?: string, plain?: string) => {
    const text = rich ?? (plain === undefined ? '' : xml(body(plain) ?? ''));
    return `${text.trim() ? `${text} ` : ''}${placeholder(file)}`;
  });
  out = out.replace(anchorLink, (_, anchor: string, rich?: string, plain?: string) => {
    const text = rich ?? (plain === undefined ? xml(`#${unxml(anchor)}`) : xml(body(plain) ?? ''));
    return `<a href="#${anchor}">${text}</a>`;
  });
  let restore = (text: string) => text;
  if (mentions.length) {
    const byToken = new Map(mentions.map((m) => [m.token, m]));
    const pattern = new RegExp(mentions.map((m) => m.token).join('|'), 'g');
    const original = (token: string) => byToken.get(token)?.original ?? token;
    restore = (text) => text.replace(pattern, original);
    // Text between tags gets a mention element, except in a value such as a macro parameter; a
    // placeholder in an attribute or a value gets the markup back as text.
    let values = 0;
    out = out.replace(/<[^>]*>|[^<]+/g, (part) => {
      const tag = valueElement.exec(part);
      if (tag && !tag[3]) values = Math.max(0, values + (tag[1] ? -1 : 1));
      if (part.startsWith('<') || values > 0)
        return part.replace(pattern, (token) => xml(original(token)));
      return part.replace(pattern, (token) => {
        const mention = byToken.get(token);
        if (!mention) return token;
        return mention.accountId === undefined
          ? xml(mention.text)
          : `<ac:link><ri:user ri:account-id="${xml(mention.accountId)}" /></ac:link>`;
      });
    });
  }
  // A body can't hold `]]>`, but one put back can (`[~name]` before `]>`): split it across two
  // sections, so the rest stays text.
  out = out.replace(
    masked,
    (_, index: string) =>
      `<![CDATA[${restore(bodies[+index] ?? '').replaceAll(']]>', ']]]]><![CDATA[>')}]]>`,
  );
  return { storage: out, report: report.list() };
}

/** An editor-format node as JSON; only the fields the app looks at are typed. */
type Node = Record<string, unknown>;
const unsupportedKey = '__confluenceADFMigrationUnsupportedContentInternalExtension__';
// Nodes inside a block, where a placeholder is text: inline nodes, and media in their group.
const inlineTypes = new Set([
  'inlineExtension',
  'media',
  'mediaInline',
  'status',
  'mention',
  'emoji',
]);

const coreMacro = 'com.atlassian.confluence.macro.core';
const macroNodes = new Set(['extension', 'inlineExtension', 'bodiedExtension']);

/** A macro's parameters as in its markup tag: `:default|name=value`, Confluence's own left out. */
function tagParameters(parameters: unknown) {
  const values =
    isRecord(parameters) && isRecord(parameters.macroParams) ? parameters.macroParams : {};
  const parts: string[] = [];
  for (const [name, entry] of Object.entries(values)) {
    const value = isRecord(entry) && typeof entry.value === 'string' ? entry.value : null;
    if (value === null || name.startsWith('_')) continue;
    if (name === '') parts.unshift(value);
    else parts.push(`${name}=${value}`);
  }
  return parts.length ? `:${parts.join('|')}` : '';
}

/** A character reference as its character; one that names no character stays as written. */
const character = (whole: string, code: number) =>
  Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;

/**
 * The text of an unsupported piece of storage format, without its tags: entities read outside
 * CDATA, which holds the user's own text as written.
 */
function storageText(value: unknown) {
  if (typeof value !== 'string') return '';
  return value
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map((piece, i) =>
      i % 2
        ? piece.slice(9, -3)
        : unxml(
            piece
              .split(/<[^>]*>/)
              .join('')
              .replace(/&nbsp;/g, ' ')
              .replace(/&#(\d{1,7});/g, (whole, code: string) => character(whole, Number(code)))
              .replace(/&#x([0-9a-f]{1,6});/gi, (whole, code: string) =>
                character(whole, parseInt(code, 16)),
              ),
          ),
    )
    .join('')
    .replace(/[ \t\r\n]+/g, ' ')
    .trim();
}

/**
 * Text outside code without the storage format's line breaks and indents: a line break inside text
 * is a space, and none is kept at the start or end of a block or next to a hard break, as Confluence
 * shows it.
 */
function collapseLines(content: Node[]) {
  const edge = (node: Node | undefined) => node === undefined || node.type === 'hardBreak';
  return content
    .map((node, i) => {
      if (node.type !== 'text' || typeof node.text !== 'string' || !node.text.includes('\n'))
        return node;
      // Each line break with the spaces and line breaks around it becomes one space, in one pass.
      const lines = node.text.split('\n');
      const last = lines.length - 1;
      const trimmed = lines.map((line, n) => {
        const start = n > 0 ? trimSpacesStart(line) : line;
        return n < last ? trimSpacesEnd(start) : start;
      });
      const starts = trimmed[0] === '';
      const ends = trimmed[last] === '';
      let text = [
        trimmed[0],
        ...trimmed.slice(1, last).filter((line) => line !== ''),
        trimmed[last],
      ].join(' ');
      if (starts && edge(content[i - 1])) text = text.slice(1);
      if (ends && edge(content[i + 1]) && text.endsWith(' ')) text = text.slice(0, -1);
      return { ...node, text };
    })
    .filter((node) => node.type !== 'text' || node.text !== '');
}

const isSpace = (char: string | undefined) => char === ' ' || char === '\t';
function trimSpacesStart(text: string) {
  let start = 0;
  while (isSpace(text[start])) start++;
  return text.slice(start);
}
function trimSpacesEnd(text: string) {
  let end = text.length;
  while (end > 0 && isSpace(text[end - 1])) end--;
  return text.slice(0, end);
}

/**
 * A paragraph's or heading's text without spaces at its start and end, which the markup's table
 * cells (`| value |`) and line ends carry and a page doesn't show.
 */
function trimEdges(content: Node[]) {
  const out = [...content];
  const edit = (i: number, change: (text: string) => string) => {
    const node = out[i];
    if (node?.type === 'text' && typeof node.text === 'string')
      out[i] = { ...node, text: change(node.text) };
  };
  edit(0, trimSpacesStart);
  edit(out.length - 1, trimSpacesEnd);
  return out.filter((node) => node.type !== 'text' || node.text !== '');
}

/** Pass 3, on the editor format. A malformed document throws. */
export function finishAdf(value: unknown) {
  if (!isRecord(value) || value.type !== 'doc' || !Array.isArray(value.content))
    throw Error('Malformed document');
  const report = new Report();
  const visit = (node: unknown): Node[] => {
    if (!isRecord(node) || typeof node.type !== 'string') throw Error('Malformed node');
    const attrs = isRecord(node.attrs) ? node.attrs : {};
    const inline = inlineTypes.has(node.type);
    const text = (content: string): Node[] =>
      inline || node.type === 'text'
        ? content
          ? [{ type: 'text', text: content }]
          : []
        : [{ type: 'paragraph', content: content ? [{ type: 'text', text: content }] : [] }];
    // A macro the first pass let through, which no markup should reach: its tag, as text.
    if (
      macroNodes.has(node.type) &&
      attrs.extensionType === coreMacro &&
      typeof attrs.extensionKey === 'string' &&
      !keptMacros.has(attrs.extensionKey.toLowerCase())
    ) {
      const name = attrs.extensionKey;
      const tag = `{${name}${tagParameters(attrs.parameters)}}`;
      report.add('macro', macroName(name));
      if (node.type === 'inlineExtension') return [{ type: 'text', text: tag }];
      if (node.type === 'extension') return text(tag);
      report.add('macro', macroName(name));
      const body = Array.isArray(node.content) ? node.content.flatMap(visit) : [];
      return [...text(tag), ...body, ...text(`{${name}}`)];
    }
    if (attrs.extensionKey === unsupportedKey) {
      report.add('unsupported', 'content');
      const parameters = isRecord(attrs.parameters) ? attrs.parameters : {};
      return text(storageText(parameters.cxhtml) || '[unsupported content]');
    }
    // An attachment the storage pass didn't recognize. Confluence's placeholder status has no
    // localId; a {status} the user wrote carries its macro ID there (measured).
    if (
      (node.type === 'status' &&
        attrs.text === 'Unknown Attachment' &&
        attrs.localId === undefined) ||
      ((node.type === 'media' || node.type === 'mediaInline') && attrs.id === 'UNKNOWN_MEDIA_ID')
    ) {
      const name = typeof attrs.__fileName === 'string' ? attrs.__fileName : 'file';
      report.add('attachment', name);
      return text(`[attachment: ${name}]`);
    }
    const out: Node = { ...node };
    if (Array.isArray(node.content)) {
      let content = node.content.flatMap(visit);
      // The text between the markup's {code} lines, without the line breaks next to the tags.
      if (node.type === 'codeBlock') {
        const trim = (i: number, edge: (text: string) => string) => {
          const item = content[i];
          if (item && typeof item.text === 'string')
            content[i] = { ...item, text: edge(item.text) };
        };
        trim(0, (t) => (t.startsWith('\n') ? t.slice(1) : t));
        trim(content.length - 1, (t) => (t.endsWith('\n') ? t.slice(0, -1) : t));
        content = content.filter((n) => n.type !== 'text' || n.text !== '');
      } else {
        content = collapseLines(content);
        if (node.type === 'paragraph' || node.type === 'heading') content = trimEdges(content);
      }
      // A media group or single holds only media: the placeholder for one Confluence lost goes in
      // a paragraph before it, and one left with no media is that paragraph alone.
      if (node.type === 'mediaSingle' || node.type === 'mediaGroup') {
        const hasMedia = content.some((n) => n.type === 'media');
        const stays = (n: Node) => n.type === 'media' || (hasMedia && n.type === 'caption');
        // Without media, a caption's own text goes in the paragraph.
        const rest = content
          .filter((n) => !stays(n))
          .flatMap((n) =>
            n.type === 'caption' && Array.isArray(n.content) ? (n.content as Node[]) : [n],
          );
        const before: Node[] = rest.length ? [{ type: 'paragraph', content: rest }] : [];
        return hasMedia ? [...before, { ...out, content: content.filter(stays) }] : before;
      }
      out.content = content;
    }
    return [out];
  };
  const doc = { ...value, content: value.content.flatMap(visit) };
  return { adf: doc, report: report.list() };
}

/**
 * The SHA-256 of a converted page, ignoring the IDs Confluence makes up on each conversion where
 * it puts them (a node's `attrs.localId`, a macro's `macroMetadata.macroId`), and the
 * `macroParams._parentId` it adds on some conversions only and replaces with the new page's ID on
 * store (measured), so the page previewed and the page created compare equal. A parameter the user
 * gave the first two names still counts.
 */
export function digest(adf: unknown) {
  const madeUp: Record<string, string> = {
    attrs: 'localId',
    macroMetadata: 'macroId',
    macroParams: '_parentId',
  };
  const canonical = (value: unknown, parent?: string): unknown => {
    if (Array.isArray(value)) return value.map((item) => canonical(item));
    if (!isRecord(value)) return value;
    const skip = parent !== undefined && Object.hasOwn(madeUp, parent) ? madeUp[parent] : undefined;
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => key !== skip)
        .sort()
        .map((key) => [key, canonical(value[key], key)]),
    );
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(adf)))
    .digest('hex');
}

/** Report items from every pass, merged; past the limit, the last item says how many more. */
export function mergeReports(...lists: ReportItem[][]): ReportItem[] {
  const report = new Report();
  for (const list of lists) report.merge(list);
  const items = report.list();
  if (items.length <= reportLimit) return items;
  const shown = items.slice(0, reportLimit - 1);
  return [...shown, { kind: 'more', name: 'items', count: items.length - shown.length }];
}
