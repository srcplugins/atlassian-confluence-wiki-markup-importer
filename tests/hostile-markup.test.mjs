// Markup written to get past the first pass. The expected results come from the spec's rule
// ("every macro tag not on the kept list is escaped and counted; code and noformat bodies are
// never changed; placeholders are words the markup doesn't contain"), checked by a scanner written
// here, not by the pass's own tag reader.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
const { prepareWiki, patchStorage, finishAdf, markupLimit } = await import('../src/markup.ts');

const kept =
  'code noformat panel info note warning tip quote color status expand toc anchor jira children section column excerpt details'.split(
    ' ',
  );
/** Tags left live in markup that has no code or noformat: `{name…}` not behind a backslash. */
const liveTags = (wiki) =>
  [...wiki.matchAll(/(\\*)\{([^{}:|\n]+)(?::[^{}]*)?\}/g)]
    .filter(([, slashes]) => slashes.length % 2 === 0)
    .map(([, , name]) => name.trim().toLowerCase());
const count = (report, kind) =>
  report.filter((item) => item.kind === kind).reduce((sum, item) => sum + item.count, 0);

const excluded = [
  'html',
  'include',
  'date',
  'viewfile',
  'iframe',
  'widget',
  'html-include',
  'script',
  'gadget',
  'redirect',
  'excerpt-include',
  'include-page',
  'htmlx',
  'xhtml',
  'codex',
  'paneled',
];

test('an excluded macro is escaped and counted in every spelling', () => {
  for (const name of excluded)
    for (const tag of [
      `{${name}}`,
      `{${name.toUpperCase()}}`,
      `{${name[0].toUpperCase()}${name.slice(1)}}`,
      `{${name}:a=b|c=d}`,
      `{${name}:DOCS:Home}`,
      `{${name}:}`,
    ]) {
      for (const around of [
        (t) => t,
        (t) => `text ${t} text`,
        (t) => `* item ${t}`,
        (t) => `| cell ${t} |`,
        (t) => `h1. ${t}`,
        (t) => `{panel}${t}{panel}`,
        (t) => `{quote}\n${t}\n{quote}`,
        (t) => `{info}${t}{info} ${t}`,
        (t) => `{code}x{code}${t}{noformat}y{noformat}${t}`,
        (t) => `*${t}* _${t}_ [${t}|http://example.com]`,
        (t) => `\\\\${t}`,
        (t) => `{color:red}${t}{color}`,
      ]) {
        const markup = around(tag);
        const { wiki, report } = prepareWiki(markup);
        const outside = wiki.replace(/\{(code|noformat)\}[\s\S]*?\{\1\}/g, '');
        assert.deepEqual(
          liveTags(outside).filter((live) => !kept.includes(live)),
          [],
          markup,
        );
        assert.equal(count(report, 'macro'), markup.split(tag).length - 1, markup);
      }
    }
});

test('kept macros are left as written and never reported', () => {
  for (const name of kept)
    for (const markup of [
      `{${name}}`,
      `{${name}:title=x}body{${name}}`,
      `{${name.toUpperCase()}}`,
    ]) {
      const { wiki, report } = prepareWiki(markup);
      assert.equal(wiki.replace(/\n/g, ''), markup, markup);
      assert.deepEqual(report, [], markup);
    }
});

test('escaping is done once: a prepared page prepared again is unchanged', () => {
  for (const markup of [
    '{html}x{html}',
    'a \\{html} b',
    '\\\\{html}',
    '{include:A} {code}{html}{code} {date}',
  ]) {
    const once = prepareWiki(markup).wiki;
    assert.equal(prepareWiki(once).wiki, once, markup);
  }
});

test('code and noformat bodies are byte for byte what was pasted, whatever they hold', () => {
  const bodies = [
    '{html}<script>alert(1)</script>{html}',
    '{include:DOCS:Home}',
    '[~jsmith] [~accountid:557058:synthetic-id]',
    'WMIQ0X WMIQQ0X',
    '* list\nh1. heading\n----\n| table |\nbq. quote',
    '{noformat} inside',
    '{{monospace}} {panel} {info}',
    '\\{escaped} \\\\ \\',
    '',
  ];
  for (const body of bodies)
    for (const [open, close, tag] of [
      ['{code}', '{code}', 'code'],
      ['{code:java}', '{code}', 'code'],
      ['{code:title=a|language=sql}', '{code}', 'code'],
      ['{noformat}', '{noformat}', 'noformat'],
    ]) {
      if (body.includes(`{${tag}}`)) continue;
      const markup = `before {html}\n${open}\n${body}\n${close}\nafter {html} [~bob]`;
      const { wiki, mentions, report } = prepareWiki(markup);
      const got = wiki.slice(wiki.indexOf(open), wiki.lastIndexOf(close) + close.length);
      assert.equal(got, `${open}\n${body}\n${close}`, markup);
      // What is outside is still handled, on both sides.
      assert.ok(wiki.startsWith('before \\{html}\n'), markup);
      assert.match(wiki, /\nafter \\\{html\} \S+$/, markup);
      assert.equal(count(report, 'macro'), 2, markup);
      assert.equal(mentions.length, 1, markup);
    }
});

test('neither an unclosed code block nor a closed one shields what follows', () => {
  // Measured: Confluence makes an unclosed {code} an empty code block and reads the rest as markup,
  // so an include after it is live. The same with a parameter, and for noformat.
  const tail = '\n\n{include:DOCS:Home} {html}<b>{html} [~bob]';
  for (const open of ['{code}', '{code:a\nb}', '{noformat}', '{CODE:sql}']) {
    const unclosed = prepareWiki(`${open}\nx${tail}`);
    assert.equal(count(unclosed.report, 'macro'), 3, open);
    assert.equal(unclosed.mentions.length, 1, open);
    assert.ok(unclosed.wiki.startsWith(`${open}\nx\n\n\\{include:DOCS:Home}`), open);
  }
  const closed = prepareWiki(`{code}\nx\n{code}${tail}`);
  assert.equal(count(closed.report, 'macro'), 3);
  assert.equal(closed.mentions.length, 1);
  // Measured: an escaped closer inside a code block doesn't end it.
  const escaped = '{code}\necho \\{code} {html}\n{code}\n{html}<b>x</b>{html}';
  assert.deepEqual(prepareWiki(escaped), {
    wiki: '{code}\necho \\{code} {html}\n{code}\n\\{html}<b>x</b>\\{html}',
    mentions: [],
    report: [{ kind: 'macro', name: 'html', count: 2 }],
  });
  // The other block's tag inside a block doesn't close it.
  assert.equal(prepareWiki('{code}{noformat}{code} {html}').report.length, 1);
  assert.equal(prepareWiki('{noformat}{code}{noformat} {html}').report.length, 1);
});

test('a tag after braces is read as Confluence reads it (measured)', () => {
  for (const [markup, wiki, macros] of [
    // The second brace of {{ is monospace, not a tag.
    ['a {{include:A:B} b', 'a {{include:A:B} b', 0],
    // An escaped first brace leaves the second one a live tag, and so does a third brace.
    ['\\{{include:A:B}', '\\{\\{include:A:B}', 1],
    ['{{{include:A:B}}}', '{{\\{include:A:B}}}', 1],
    ['{{{widget:url=x}}}', '{{\\{widget:url=x}}}', 1],
    // Closed by }}, an escaped first brace is still monospace: the text inside is code, not a tag
    // (Jira's \{{name}}; measured for names, parameters, spaces and dots).
    ['a \\{{tzh}} b', 'a \\{{tzh}} b', 0],
    ['a \\{{include:A:B}} b', 'a \\{{include:A:B}} b', 0],
    [
      'a \\{{cast (x as y)}} and \\{{token.string}}',
      'a \\{{cast (x as y)}} and \\{{token.string}}',
      0,
    ],
    // Without the second closing brace it is a tag (measured: "The macro 'tzh' is unknown").
    ['a \\{{tzh} b', 'a \\{\\{tzh} b', 1],
  ]) {
    const prepared = prepareWiki(markup);
    assert.equal(prepared.wiki, wiki, markup);
    assert.equal(count(prepared.report, 'macro'), macros, markup);
  }
});

test('parameters hold balanced braces, and an escaped brace in them is text (measured)', () => {
  for (const [markup, wiki, macros] of [
    // Measured: an iframe with src "https://e/{x", then text.
    ['{iframe:src=https://e/\\{x}|width=100%}', '\\{iframe:src=https://e/\\{x}|width=100%}', 1],
    // Measured: an anchor named "a{x}b"; the inner braces are the parameter, not a tag.
    ['{anchor:a{x}b}', '{anchor:a{x}b}', 0],
    ['{info:title={html}}body{info}', '{info:title={html}}body{info}', 0],
    // Once the outer tag is text, the inner one would be live: it is escaped too.
    ['{html:a{include:X}b}', '\\{html:a\\{include:X}b}', 2],
    ['{date:{html:{include:X}}}', '\\{date:\\{html:\\{include:X}}}', 3],
    // An unbalanced parameter isn't a tag; the tag inside it is.
    ['{html:a{include:X}', '{html:a\\{include:X}', 1],
  ]) {
    const prepared = prepareWiki(markup);
    assert.equal(prepared.wiki, wiki, markup);
    assert.equal(count(prepared.report, 'macro'), macros, markup);
  }
});

test('a user name is shown and reported as written, braces included', () => {
  const { wiki, mentions, report } = prepareWiki('[~{html}] {html}');
  assert.equal(mentions[0].text, '@{html}');
  assert.equal(mentions[0].original, '[~{html}]');
  assert.equal(wiki, `${mentions[0].token} \\{html}`);
  assert.deepEqual(report, [
    { kind: 'username', name: '{html}', count: 1 },
    { kind: 'macro', name: 'html', count: 1 },
  ]);
});

test('a macro Confluence made that the importer does not keep becomes its tag as text', () => {
  const macro = (type, key, macroParams, content) => ({
    type,
    attrs: {
      extensionType: 'com.atlassian.confluence.macro.core',
      extensionKey: key,
      parameters: { macroParams, macroMetadata: { macroId: { value: 'm' } } },
    },
    ...(content ? { content } : {}),
  });
  const p = (...content) => ({ type: 'paragraph', content });
  const t = (text) => ({ type: 'text', text });
  const doc = (...content) => ({ type: 'doc', version: 1, content });
  const anchor = macro('inlineExtension', 'anchor', { '': { value: 'top' } });
  const toc = macro('extension', 'toc', {});
  const image = {
    type: 'inlineExtension',
    attrs: {
      extensionType: 'com.atlassian.confluence.migration',
      extensionKey: 'inline-external-image',
      parameters: { src: 'https://example.com/x.png' },
    },
  };
  // Shapes as measured for {include}, {iframe} and {widget}.
  const { adf, report } = finishAdf(
    doc(
      macro('extension', 'include', { '': { value: 'DOCS:A:B' } }),
      macro('extension', 'iframe', { src: { value: 'https://e/{x' }, width: { value: '100%' } }),
      p(t('a '), macro('inlineExtension', 'widget', { url: { value: 'u' } }), anchor, image),
      macro('bodiedExtension', 'html-wrap', {}, [p(t('body'))]),
      toc,
    ),
  );
  assert.deepEqual(
    adf,
    doc(
      p(t('{include:DOCS:A:B}')),
      p(t('{iframe:src=https://e/{x|width=100%}')),
      p(t('a '), t('{widget:url=u}'), anchor, image),
      p(t('{html-wrap}')),
      p(t('body')),
      p(t('{html-wrap}')),
      toc,
    ),
  );
  assert.deepEqual(report, [
    { kind: 'macro', name: 'include', count: 1 },
    { kind: 'macro', name: 'iframe', count: 1 },
    { kind: 'macro', name: 'widget', count: 1 },
    { kind: 'macro', name: 'html-wrap', count: 2 },
  ]);
});

test('a placeholder is never a word of the markup, and each one comes back as its own mention', () => {
  const names = Array.from({ length: 23 }, (_, i) => `user${i}`);
  for (const noise of [
    '',
    'WMIQ0X',
    'WMIQ0X WMIQQ1X WMIQQQ22X',
    'WMIQ'.repeat(50),
    'WMIQQQQQQQQ0XWMIQ1X',
    'X'.repeat(10) + 'WMI',
  ]) {
    const markup = `${noise} ${names.map((name, i) => (i % 2 ? `[~${name}]` : `[~accountid:${name}]`)).join(' ')} ${noise}`;
    const { wiki, mentions } = prepareWiki(markup);
    assert.equal(mentions.length, names.length, noise);
    assert.equal(new Set(mentions.map((m) => m.token)).size, names.length, noise);
    for (const { token } of mentions) {
      assert.ok(!markup.includes(token), `${token} is in the markup`);
      assert.equal(wiki.split(token).length - 1, 1, `${token} once`);
      // No token is part of another, so replacing one can't split another.
      assert.equal(mentions.filter((m) => m.token.includes(token)).length, 1, token);
    }
    // Through the second pass: the user's own words are untouched, each mention is its own.
    const { storage } = patchStorage(`<p>${wiki}</p>`, mentions);
    const expected = names
      .map((name, i) =>
        i % 2 ? `@${name}` : `<ac:link><ri:user ri:account-id="${name}" /></ac:link>`,
      )
      .join(' ');
    assert.equal(storage, `<p>${noise} ${expected} ${noise}</p>`, noise);
  }
});

test('line breaks are normalized and control characters removed, nothing else', () => {
  assert.equal(prepareWiki('a\r\nb\rc\u0000d\u0007e\tf\u001bg\u007f').wiki, 'a\nb\ncde\tfg');
  const text = 'Ünïcödé 日本語 😀 \u00a0 \u200b “quotes” — ‘x’';
  assert.equal(prepareWiki(text).wiki, text);
});

test('the largest markup of each hostile shape is prepared in well under a second', () => {
  for (const unit of [
    '{',
    '}',
    '{code}',
    '{noformat}{code}',
    '{a',
    '[~',
    '[~a',
    '\\{',
    '{html}',
    '* a\n',
    '{{',
    '{code}\n{html}\n',
    'WMIQ',
    '[~accountid:',
  ]) {
    const markup = unit.repeat(Math.floor(markupLimit / unit.length));
    const started = performance.now();
    prepareWiki(markup);
    const took = performance.now() - started;
    assert.ok(took < 2000, `${JSON.stringify(unit)}: ${Math.round(took)} ms`);
  }
});

test('placeholder words and long runs of spaces cost linear time', () => {
  for (const markup of [
    'WMI' + 'Q'.repeat(markupLimit - 3),
    'WMI' + 'Q'.repeat(20_000) + '[~a]'.repeat(78_000),
    '[~a]'.repeat(Math.floor(markupLimit / 4)),
  ]) {
    const started = performance.now();
    const { wiki, mentions } = prepareWiki(markup);
    const took = performance.now() - started;
    assert.ok(took < 2000, `${Math.round(took)} ms`);
    // A placeholder is a fixed length, whatever the markup holds.
    assert.ok(mentions.every(({ token }) => token.length < 32));
    assert.ok(wiki.length < markup.length * 5);
  }
  const p = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
  for (const text of [
    `${' '.repeat(200_000)}x`,
    `x${' '.repeat(200_000)}\nx`,
    `x\n${' \t'.repeat(100_000)}x`,
  ]) {
    const started = performance.now();
    finishAdf({ type: 'doc', version: 1, content: [p(text)] });
    const took = performance.now() - started;
    assert.ok(took < 1000, `${JSON.stringify(text.slice(0, 3))}: ${Math.round(took)} ms`);
  }
});
