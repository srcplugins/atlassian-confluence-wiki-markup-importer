// The kill test's 30 wiki markup samples (spec, Proof of concept), written for this test. They
// keep the constructs of real issue descriptions (tables, code and noformat, panels, quotes,
// colors, lists, links, attachments, emoticons, mentions, escapes, and the Jira editor's
// `{{{}x{}}}` and `{*}bold{*}`, with its no-break spaces); their text, names and addresses are
// invented (example domains only).
//
// `report` is the conversion report each sample is expected to get, written from reading the
// markup before the first run (kind and name; counts aren't predicted). The kill criterion: a
// sample passes when its preview succeeds and its report holds nothing but attachments and macros
// the importer deliberately keeps as text (Confluence-only macros such as `{include}`). Kill
// threshold: at least 25 of 30 pass. Predicted: 26 (04, 19, 22 and 23 fail).

const sample = (file, features, report = []) => ({ file, features, report });
const attachment = (name) => ({ kind: 'attachment', name });

export const samples = [
  sample(
    '01-tables-lists-attachment',
    'tables, ordered lists with nested bullets, headings, bare links, attachment link',
    [attachment('tile-reader-prefetch-repro.zip')],
  ),
  sample('02-linked-runs-noformat', 'table of linked CI runs, noformat log, lists, headings'),
  sample(
    '03-tables-noformat-attachment',
    'tables, noformat, lists, headings, monospace with a colon, attachment link',
    [attachment('pebblebed-guard-snapshot-repro.sh')],
  ),
  // `{{: "${QUARRY_RUN_DIR:=$QUARRY_HOME/run}"}}`: shell text Confluence takes for a macro tag.
  sample(
    '04-shell-braces-monospace',
    'table, code, quote, headings, escaped dashes, monospace with shell braces',
    [{ kind: 'macro', name: 'quarry_run_dir' }],
  ),
  sample(
    '05-editor-monospace-code',
    'code with braces, noformat, lists, headings, no-break space lines, `{{{}x{}}}` monospace',
  ),
  sample(
    '06-code-escaped-braces',
    'code with `\\{` escapes, table, ordered list, links, `{{{}x{}}}` monospace',
  ),
  sample('07-table-quote-ordered', 'table, quotes, ordered list, headings, links'),
  sample('08-table-code-emoticons', 'table, code, bulleted list, headings, emoticons'),
  sample(
    '09-editor-bold-noformat-code',
    'code, noformat with braces, lists, `{*}bold{*}`, `{{{}x{}}}`, an emoticon',
  ),
  sample('10-tables-links-emoticons', 'tables, bulleted list, links, emoticons'),
  sample(
    '11-editor-bold-throughout',
    'code in list items, noformat, lists, rule, `{*}bold{*}` and `{{{}x{}}}` throughout, an escaped star, a format character',
  ),
  sample(
    '12-escaped-braces',
    'code, noformat, headings, links, escaped braces `{\\{x}}` and `\\{{x}}`',
  ),
  sample(
    '13-colored-panels-quote',
    'panels with colors and an emoticon title, quote with a heading and an ordered list',
  ),
  sample(
    '14-nested-panels-empty-items',
    'nested panels, ordered list with empty items, heading, links, an emoticon',
  ),
  sample('15-titled-panels-code', 'panels with title colors, code in a panel, ordered list, links'),
  sample(
    '16-panel-colors-monospace',
    'titled panel with border and title colors, color, `{{{color}…}}}`',
  ),
  sample('17-vote-table-colors-quote', 'CI vote table with colors, quote'),
  sample('18-colored-cells-link', 'CI vote table row of colored cells with a link'),
  // `{4KB, 64KB, 1MB, 16MB}`: a set in prose, which Confluence takes for a macro tag.
  sample('19-checklist-panels-in-cells', 'release checklist table with a panel in each cell', [
    { kind: 'macro', name: '4kb, 64kb, 1mb, 16mb' },
  ]),
  sample('20-code-headings-bold', 'code with `!x!` and `%x%`, headings, links, bold, emoji'),
  sample(
    '21-references-attached-image',
    'bulleted lists, headings, numbered references, attached image with size',
    [attachment('image-2026-01-05-10-00-00-000.png')],
  ),
  // A user name mention: Cloud mentions need an account ID, so it becomes "@name" text.
  sample('22-tables-mention', 'table, bulleted list, headings, links, user mention', [
    { kind: 'username', name: 'maintainer' },
  ]),
  sample('23-code-bare-link-mention', 'code, ordered list, bare link, user mention', [
    { kind: 'username', name: 'maintainer' },
  ]),
  sample('24-regex-code-noformat', 'table, code, noformat with `[^,]` regular expressions'),
  sample('25-code-dashed-panels', 'code, dashed panels, ordered and dash lists, bold, italics'),
  sample('26-noformat-xml-quote', 'noformat build output and XML, quotes, dash list, links'),
  sample('27-json-code-quote', 'JSON code, quote, links, monospace'),
  sample(
    '28-code-noformat-hashes',
    'code, noformat, bulleted lists, headings, long monospace, emoji',
  ),
  sample('29-table-code-lists', 'table, code, ordered and bulleted lists, headings'),
  sample('30-noformat-lists-headings', 'noformat, ordered and bulleted lists, headings, monospace'),
];

// Confluence macros that only make sense inside one Confluence site, which the importer keeps as
// text on purpose (spec, Behavior and limits).
const confluenceOnly = new Set([
  'include',
  'excerpt-include',
  'html',
  'html-include',
  'date',
  'viewfile',
  'attachments',
  'gallery',
  'pagetree',
  'contentbylabel',
  'recently-updated',
  'livesearch',
  'profile',
  'widget',
]);
/** What a passing sample's report may hold: attachments and the macros kept as text on purpose. */
export const allowed = (item) =>
  item.kind === 'attachment' || (item.kind === 'macro' && confluenceOnly.has(item.name));

export const threshold = 25;
