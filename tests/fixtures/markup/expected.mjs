// The page each corpus file should become, written by hand from what the markup means, as the
// outline in tests/hosted/support/outline.mjs: one line per node, two spaces per level. Where
// Confluence's own converter decides something the markup doesn't (a panel's type, `{code:bash}`
// as `shell`, a link to a missing page), the line says what Confluence was measured to do, and a
// comment says so. `MEMBER_ACCOUNT` stands for the member's account ID.

const lines = (text) => text.trim().split('\n');
const cell = (kind, ...content) => [
  `    ${kind}`,
  '      paragraph',
  ...content.map((c) => `        ${c}`),
];
const row = (...cells) => ['  tableRow', ...cells.flat()];

export const corpus = {
  basic: {
    outline: lines(`
heading 1
  text "Heading one"
heading 2
  text "Heading two"
heading 3
  text "Heading three"
heading 4
  text "Heading four"
heading 5
  text "Heading five"
heading 6
  text "Heading six"
paragraph
  text "bold" strong
  text " "
  text "italic" em
  text " "
  text "struck" strike
  text " "
  text "under" underline
  text " "
  text "mono" code
  text " "
  text "sup" sup
  text " "
  text "sub" sub
  text " "
  text "cite" em
paragraph
  text "First line"
  hardBreak
  text "second line"
paragraph
  text "Escaped *not bold* and -not struck-"
rule
paragraph
  text "Last paragraph."`),
    report: [],
  },
  lists: {
    outline: lines(`
paragraph
  text "Intro paragraph."
bulletList
  listItem
    paragraph
      text "one"
    bulletList
      listItem
        paragraph
          text "two"
        bulletList
          listItem
            paragraph
              text "three"
            bulletList
              listItem
                paragraph
                  text "four"
  listItem
    paragraph
      text "back"
orderedList
  listItem
    paragraph
      text "first"
    orderedList
      listItem
        paragraph
          text "nested"
    bulletList
      listItem
        paragraph
          text "mixed bullet"
  listItem
    paragraph
      text "second"
heading 2
  text "Heading right after a list"
bulletList
  listItem
    paragraph
      text "dash item"
  listItem
    paragraph
      text "dash two"
rule
paragraph
  text "Closing paragraph."`),
    report: [],
  },
  tables: {
    outline: [
      'table',
      ...row(
        cell('tableHeader', 'text "Area"'),
        cell('tableHeader', 'text "Result"'),
        cell('tableHeader', 'text "Notes"'),
      ),
      ...row(
        cell('tableCell', 'text "Login"'),
        cell('tableCell', 'text "PASS" strong'),
        cell('tableCell', 'text "docs" link(https://example.com/docs)'),
      ),
      // Confluence keeps an empty cell as a non-breaking space.
      ...row(
        cell('tableCell', 'text "Billing"'),
        cell('tableCell', 'text " "'),
        cell('tableCell', 'text "empty middle cell"'),
      ),
      'table',
      ...row(cell('tableHeader', 'text "Row head"'), cell('tableCell', 'text "value one"')),
      ...row(cell('tableHeader', 'text "Second head"'), cell('tableCell', 'text "value two"')),
    ],
    report: [],
  },
  code: {
    // Confluence puts a code title in a bold heading above the block.
    outline: lines(`
codeBlock
  text "plain code"
codeBlock sql
  text "select * from runs where status = 'fail';"
heading 5
  text "Run.java" strong
codeBlock java
  text "class Run {}"
codeBlock
  text "*not bold* {unknownmacro} [~jsmith]"
codeBlock javascript
  text "const a = '{html}';\\n// h1. not a heading"`),
    report: [],
  },
  panels: {
    // Confluence's panel types: a colored panel is custom, note is warning, warning is error.
    outline: lines(`
panel custom
  paragraph
    text "Heads up" strong
  paragraph
    text "Panel body."
panel info
  paragraph
    text "Info body"
panel warning
  paragraph
    text "Note body"
panel error
  paragraph
    text "Warning body"
panel success
  paragraph
    text "Tip body"
blockquote
  paragraph
    text "Quoted body"
blockquote
  paragraph
    text "A block quote"`),
    report: [],
  },
  links: {
    // A page link, and anything Confluence takes for one (`javascript:`), is a link to create
    // that page: never a script.
    outline: lines(`
paragraph
  text "Plain "
  text "https://example.com/plain" link(https://example.com/plain)
  text " and "
  text "https://example.com/bare" link(https://example.com/bare)
paragraph
  text "Example" link(https://example.com/text)
  text " and "
  text "Mail" link(mailto:someone@example.com)
paragraph
  text "#section" link(#section)
  text " and "
  text "Some Page" link(create DOCS/Some Page)
  text " and "
  text "Named" link(create DOCS/Some Page)
paragraph
  text "alert(1)" link(create javascript/alert(1))
  text " and "
  text "Query" link(https://example.com/a?b=1&c=2)`),
    report: [],
  },
  media: {
    outline: lines(`
mediaSingle
  media https://example.com/chart.png
mediaSingle
  media https://example.com/wide.png
paragraph
  text "Inline [attachment: logo.png] and [attachment: report.pdf] and [attachment: photo.png]"`),
    report: [
      { kind: 'attachment', name: 'logo.png', count: 1 },
      { kind: 'attachment', name: 'photo.png', count: 1 },
      { kind: 'attachment', name: 'report.pdf', count: 1 },
    ],
  },
  mentions: {
    outline: lines(`
paragraph
  text "Owner: "
  mention MEMBER_ACCOUNT
paragraph
  text "Former owner: @jsmith"`),
    report: [{ kind: 'username', name: 'jsmith', count: 1 }],
  },
  macros: {
    outline: lines(`
extension toc
paragraph
  text "Status "
  status green "Done"
  text " here."
expand "Details"
  paragraph
    text "Hidden text."
paragraph
  inlineExtension anchor
  text "Anchored text."
layoutSection
  layoutColumn
    paragraph
      text "Left column."
  layoutColumn
    paragraph
      text "Right column."
extension children
paragraph
  inlineExtension jira key=KEY-1
paragraph
  text "{include:DOCS:Home}"
paragraph
  text "{date:2026-01-01}"
paragraph
  text "{html}<b>raw</b>{html}"
paragraph
  text "{adf}{\\"type\\":\\"paragraph\\"}{adf}"
paragraph
  text "{unknownmacro}"
paragraph
  text "{unknownbody}inside{unknownbody}"`),
    // Each tag counts: a macro with a body has two.
    report: [
      { kind: 'macro', name: 'include', count: 1 },
      { kind: 'macro', name: 'date', count: 1 },
      { kind: 'macro', name: 'html', count: 2 },
      { kind: 'macro', name: 'adf', count: 2 },
      { kind: 'macro', name: '"type"', count: 1 },
      { kind: 'macro', name: 'unknownmacro', count: 1 },
      { kind: 'macro', name: 'unknownbody', count: 2 },
    ],
  },
  'generated-report': {
    // Confluence names `{code:bash}` shell.
    outline: [
      ...lines(`
heading 1
  text "Nightly test report"
panel info
  paragraph
    text "Build 4512 on main. Generated by the release pipeline."
heading 2
  text "Summary"`),
      'table',
      ...row(
        ...['Suite', 'Passed', 'Failed', 'Status'].map((t) => cell('tableHeader', `text "${t}"`)),
      ),
      ...row(
        ...['API', '412', '0'].map((t) => cell('tableCell', `text "${t}"`)),
        cell('tableCell', 'status green "PASS"'),
      ),
      ...row(
        ...['UI', '198', '3'].map((t) => cell('tableCell', `text "${t}"`)),
        cell('tableCell', 'status red "FAIL"'),
      ),
      ...row(
        ...['Migration', '54', '0'].map((t) => cell('tableCell', `text "${t}"`)),
        cell('tableCell', 'status green "PASS"'),
      ),
      ...lines(`
heading 2
  text "Failures"
orderedList
  listItem
    paragraph
      text "checkout.spec" strong
      text " - payment form timeout"
  listItem
    paragraph
      text "search.spec" strong
      text " - result count "
      text "0" color(#ff0000)
      text " expected "
      text "25" color(#008000)
  listItem
    paragraph
      text "profile.spec" strong
      text " - avatar upload"
codeBlock shell
  text "npm run test -- --grep checkout"
paragraph
  text "Owner: "
  mention MEMBER_ACCOUNT
  text ". Details in "
  text "the build log" link(https://example.com/builds/4512)
  text "."`),
    ],
    report: [],
  },
  hostile: {
    // Confluence ends the monospace at the first "}}" and keeps the last brace as text.
    outline: lines(`
paragraph
  text "<script>alert(1)</script> & <b> ©"
paragraph
  text "שלום עולם and مرحبا"
paragraph
  text "x" link(create javascript/alert(1))
paragraph
  text "monospace with {braces" code
  text "}"`),
    report: [{ kind: 'macro', name: 'braces', count: 1 }],
  },
};
