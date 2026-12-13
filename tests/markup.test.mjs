// The app's passes around Confluence's converter, on hand-written input. Storage format and editor
// format inputs have the shapes the converter was measured to produce (spec, Verified APIs); the
// expected values are what the markup means, written by hand.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const { byteLength, digest, finishAdf, mergeReports, patchStorage, prepareWiki } =
  await import('../src/markup.ts');

const corpus = (name) =>
  readFileSync(new URL(`./fixtures/markup/${name}.wiki`, import.meta.url), 'utf8');
const macro = (name, count = 1) => ({ kind: 'macro', name, count });

test('macros the importer keeps go to the converter unchanged', () => {
  const markup = [
    '{toc}',
    '{panel:title=T|bgColor=#FFFFCE}body{panel}',
    '{info}i{info} {note}n{note} {warning}w{warning} {tip}t{tip} {quote}q{quote}',
    'a {color:red}red{color} {status:colour=Green|title=OK} {anchor:here}',
    '{expand:More}x{expand}',
    '{section}{column}c{column}{section}',
    '{children} {jira:KEY-1} {excerpt}e{excerpt} {details}d{details}',
    '{Info}case{INFO}',
  ].join('\n\n');
  assert.deepEqual(prepareWiki(markup), { wiki: markup, mentions: [], report: [] });
});

test('every other macro tag is escaped and counted, whatever Confluence would take for one', () => {
  // Each of these makes Confluence refuse the whole conversion (measured).
  const { wiki, report } = prepareWiki(
    'a {include:SPACE:Page} {html}<b>x</b>{html} {"type":"p"} {a b} {1abc} {x|y} {x}y {x:{y}',
  );
  assert.equal(
    wiki,
    'a \\{include:SPACE:Page} \\{html}<b>x</b>\\{html} \\{"type":"p"} \\{a b} \\{1abc} \\{x|y} \\{x}y {x:\\{y}',
  );
  assert.deepEqual(report, [
    macro('include'),
    macro('html', 2),
    macro('"type"'),
    macro('a b'),
    macro('1abc'),
    macro('x|y'),
    macro('x'),
    macro('y'),
  ]);
});

test('braces Confluence reads as text stay as they are', () => {
  // Measured to convert: blank names, names starting with -_$*~^+?, escapes, monospace.
  for (const text of [
    'a {} b',
    'a { } b',
    'a {-x} {_x} {$x} {*x} {~x} {^x} {+x} {?x} {:x} b',
    'a \\{x} b',
    'a {{mono}} b',
  ])
    assert.deepEqual(prepareWiki(text), { wiki: text, mentions: [], report: [] });
  // An escaped backslash doesn't escape the brace after it.
  assert.deepEqual(prepareWiki('a \\\\{x} b').wiki, 'a \\\\\\{x} b');
});

test('code and noformat bodies are never changed; an unclosed tag shields nothing', () => {
  const body = '*not bold* {unknownmacro} [~jsmith]\n- item\nh1. heading';
  for (const markup of [
    `{code}\n${body}\n{code}`,
    `{code:sql}\n${body}\n{CODE}`,
    `{noformat}\n${body}\n{noformat}`,
  ])
    assert.deepEqual(prepareWiki(markup), { wiki: markup, mentions: [], report: [] });
  // Measured: Confluence makes an unclosed {code} an empty block and reads the rest as markup.
  const unclosed = prepareWiki(`{code}\n${body}`);
  assert.equal(unclosed.mentions.length, 1);
  assert.deepEqual(unclosed.report, [
    { kind: 'username', name: 'jsmith', count: 1 },
    macro('unknownmacro'),
  ]);
  assert.deepEqual(prepareWiki(`{code}x{code} {html}`).report, [macro('html')]);
});

test('a block right after a list gets a blank line, so Confluence does not nest it', () => {
  assert.equal(
    prepareWiki('* one\nh2. Heading\n# two\n----\n- three\n{info}x{info}\n* four\nbq. quote').wiki,
    '* one\n\nh2. Heading\n# two\n\n----\n- three\n\n{info}x{info}\n* four\n\nbq. quote',
  );
  assert.equal(prepareWiki('* one\n|| a ||').wiki, '* one\n\n|| a ||');
  // Not after a paragraph, a blank line or a list item's continuation line.
  for (const text of ['para\nh2. Heading', '* one\n\nh2. Heading', '* one\n** two\ncontinued'])
    assert.equal(prepareWiki(text).wiki, text);
});

test('control characters and Windows line breaks are normalized; tabs stay', () => {
  assert.equal(prepareWiki('a\u0000b\r\nc\rd\te\u007f').wiki, 'ab\nc\nd\te');
});

test('mentions become placeholders the user text cannot contain', () => {
  const { wiki, mentions, report } = prepareWiki(
    'WMIQ0X [~accountid:557058:abc-1] and [~jsmith] and [~accountid:bad id]',
  );
  const prefix = mentions[0].token.slice(0, -2);
  assert.match(prefix, /^WMI[A-VX-Z]{10}$/);
  assert.equal(wiki, `WMIQ0X ${prefix}0X and ${prefix}1X and ${prefix}2X`);
  assert.deepEqual(mentions, [
    {
      token: `${prefix}0X`,
      accountId: '557058:abc-1',
      text: '',
      original: '[~accountid:557058:abc-1]',
    },
    { token: `${prefix}1X`, text: '@jsmith', original: '[~jsmith]' },
    { token: `${prefix}2X`, text: '@accountid:bad id', original: '[~accountid:bad id]' },
  ]);
  assert.deepEqual(report, [
    { kind: 'username', name: 'jsmith', count: 1 },
    { kind: 'username', name: 'accountid:bad id', count: 1 },
  ]);
});

test('the corpus goes to the converter with only the passes applied', () => {
  // Hand-checked against each file: only the unknown macros escaped and the list separated.
  for (const name of ['basic', 'tables', 'code', 'panels', 'links'])
    assert.deepEqual(prepareWiki(corpus(name)), { wiki: corpus(name), mentions: [], report: [] });
  const report = prepareWiki(corpus('generated-report'));
  assert.equal(
    report.wiki,
    corpus('generated-report').replace('[~accountid:MEMBER_ACCOUNT]', report.mentions[0].token),
  );
  assert.deepEqual(report.report, []);
  assert.deepEqual(prepareWiki(corpus('macros')).report, [
    macro('include'),
    macro('date'),
    macro('html', 2),
    macro('adf', 2),
    macro('"type"'),
    macro('unknownmacro'),
    macro('unknownbody', 2),
  ]);
  assert.match(prepareWiki(corpus('lists')).wiki, /\* back\n# first/);
  assert.match(prepareWiki(corpus('lists')).wiki, /#\* mixed bullet\n# second\n\nh2\. /);
  assert.match(prepareWiki(corpus('lists')).wiki, /- dash two\n\n----/);
  assert.deepEqual(prepareWiki(corpus('hostile')).report, [macro('braces')]);
});

test('strike and underline spans become marks the editor format keeps, nested spans matched', () => {
  const strike = '<span style="text-decoration: line-through; ">';
  const under = '<span style="text-decoration: underline; ">';
  assert.equal(
    patchStorage(
      `<p>${strike}a <span style="color: red;">red</span> b</span> ${under}${strike}both</span></span></p>`,
      [],
    ).storage,
    '<p><s>a <span style="color: red;">red</span> b</s> <u><s>both</s></u></p>',
  );
  // An unclosed span is left alone.
  assert.equal(patchStorage(`<p>${strike}open</p>`, []).storage, `<p>${strike}open</p>`);
});

test('the code language, expand title and Jira key are named, as the editor format needs', () => {
  const macroOf = (name, parameters) =>
    `<ac:structured-macro ac:name="${name}" ac:schema-version="1" ac:macro-id="m">${parameters}<ac:plain-text-body><![CDATA[x]]></ac:plain-text-body></ac:structured-macro>`;
  const unnamedParameter = (value) => `<ac:parameter ac:name="">${value}</ac:parameter>`;
  assert.equal(
    patchStorage(macroOf('code', unnamedParameter('sql')), []).storage,
    macroOf('code', '<ac:parameter ac:name="language">sql</ac:parameter>'),
  );
  assert.equal(
    patchStorage(macroOf('expand', unnamedParameter('More')), []).storage,
    macroOf('expand', '<ac:parameter ac:name="title">More</ac:parameter>'),
  );
  assert.equal(
    patchStorage(macroOf('jira', unnamedParameter('KEY-1')), []).storage,
    macroOf('jira', '<ac:parameter ac:name="key">KEY-1</ac:parameter>'),
  );
  // A named language wins; an anchor's unnamed parameter is how Confluence stores it.
  const both =
    '<ac:parameter ac:name="">x</ac:parameter><ac:parameter ac:name="language">java</ac:parameter>';
  assert.equal(patchStorage(macroOf('code', both), []).storage, macroOf('code', both));
  const anchor = macroOf('anchor', unnamedParameter('here'));
  assert.equal(patchStorage(anchor, []).storage, anchor);
});

test('attachments become visible placeholders and are counted', () => {
  const { storage, report } = patchStorage(
    '<p><ac:image><ri:attachment ri:filename="a&amp;b.png" /></ac:image> ' +
      '<ac:link><ri:attachment ri:filename="r.pdf" /></ac:link> ' +
      '<ac:link><ri:attachment ri:filename="r.pdf"><ri:page ri:content-title="P" /></ri:attachment><ac:plain-text-link-body><![CDATA[the report]]></ac:plain-text-link-body></ac:link></p>',
    [],
  );
  // A link's own text stays before its placeholder.
  assert.equal(
    storage,
    '<p>[attachment: a&amp;b.png] [attachment: r.pdf] the report [attachment: r.pdf]</p>',
  );
  assert.deepEqual(report, [
    { kind: 'attachment', name: 'a&b.png', count: 1 },
    { kind: 'attachment', name: 'r.pdf', count: 2 },
  ]);
});

test('anchor links become links to the anchor', () => {
  assert.equal(
    patchStorage(
      '<p><ac:link ac:anchor="sec"></ac:link> <ac:link ac:anchor="a&amp;b"><ac:plain-text-link-body><![CDATA[x<y]]></ac:plain-text-link-body></ac:link> <ac:link ac:anchor="c"><ac:link-body><b>c</b></ac:link-body></ac:link></p>',
      [],
    ).storage,
    '<p><a href="#sec">#sec</a> <a href="#a&amp;b">x&lt;y</a> <a href="#c"><b>c</b></a></p>',
  );
});

test('mentions are put back: account IDs as mentions, user names as text, markup elsewhere', () => {
  const { mentions } = prepareWiki('[~accountid:557058:abc] [~j<s>]');
  const [id, name] = mentions.map((m) => m.token);
  assert.equal(
    patchStorage(
      `<p>${id} ${name}</p><a href="${id}">x</a><ac:plain-text-body><![CDATA[${name}]]></ac:plain-text-body>`,
      mentions,
    ).storage,
    '<p><ac:link><ri:user ri:account-id="557058:abc" /></ac:link> @j&lt;s&gt;</p>' +
      '<a href="[~accountid:557058:abc]">x</a><ac:plain-text-body><![CDATA[[~j<s>]]]></ac:plain-text-body>',
  );
});

const doc = (...content) => ({ type: 'doc', version: 1, content });
const p = (...content) => ({ type: 'paragraph', content });
const t = (text, marks) => (marks ? { type: 'text', text, marks } : { type: 'text', text });

test('code blocks lose only the line breaks next to their tags', () => {
  const code = (...content) => ({ type: 'codeBlock', attrs: { language: 'sql' }, content });
  assert.deepEqual(
    finishAdf(doc(code(t('\n  select 1;\n\n')), code(t('\n')), code(t('\nx'), t('y\n')))).adf,
    doc(code(t('  select 1;\n')), code(), code(t('x'), t('y'))),
  );
});

test("text loses the storage format's line breaks and the spaces at its edges", () => {
  assert.deepEqual(
    finishAdf(
      doc(
        p(t('\n\t a\n\t b '), t('c', [{ type: 'strong' }]), t(' \n')),
        p(t('x\n'), { type: 'hardBreak' }, t('\ny')),
        { type: 'heading', attrs: { level: 2 }, content: [t(' Head ')] },
        p(t(' \n ')),
        { type: 'blockquote', content: [p(t(' q '))] },
      ),
    ).adf,
    doc(
      p(t('a b '), t('c', [{ type: 'strong' }])),
      p(t('x'), { type: 'hardBreak' }, t('y')),
      { type: 'heading', attrs: { level: 2 }, content: [t('Head')] },
      p(),
      { type: 'blockquote', content: [p(t('q'))] },
    ),
  );
});

test("content Confluence couldn't convert becomes its text and is counted", () => {
  const unsupported = (type, cxhtml) => ({
    type,
    attrs: {
      extensionType: 'com.atlassian.confluence.migration',
      extensionKey: '__confluenceADFMigrationUnsupportedContentInternalExtension__',
      parameters: { cxhtml },
    },
  });
  const { adf, report } = finishAdf(
    doc(
      p(
        t('a '),
        unsupported('inlineExtension', '<ac:link ac:anchor="x"><![CDATA[x & y]]></ac:link>'),
      ),
      unsupported('extension', '<div>\n block &amp; </div>'),
    ),
  );
  assert.deepEqual(adf, doc(p(t('a '), t('x & y')), p(t('block &'))));
  assert.deepEqual(report, [{ kind: 'unsupported', name: 'content', count: 2 }]);
});

test('attachments the storage pass missed become placeholders; empty media go', () => {
  const { adf, report } = finishAdf(
    doc(
      p({ type: 'status', attrs: { text: 'Unknown Attachment', color: 'neutral' } }),
      p({ type: 'mediaInline', attrs: { id: 'UNKNOWN_MEDIA_ID', __fileName: 'f.png' } }),
      {
        type: 'mediaSingle',
        content: [{ type: 'media', attrs: { id: 'UNKNOWN_MEDIA_ID', __fileName: 'g.png' } }],
      },
      { type: 'mediaGroup', content: [] },
      {
        type: 'mediaSingle',
        attrs: { layout: 'center' },
        content: [{ type: 'media', attrs: { type: 'external', url: 'https://example.com/i.png' } }],
      },
    ),
  );
  assert.deepEqual(
    adf,
    doc(p(t('[attachment: file]')), p(t('[attachment: f.png]')), p(t('[attachment: g.png]')), {
      type: 'mediaSingle',
      attrs: { layout: 'center' },
      content: [{ type: 'media', attrs: { type: 'external', url: 'https://example.com/i.png' } }],
    }),
  );
  assert.deepEqual(report, [
    { kind: 'attachment', name: 'file', count: 1 },
    { kind: 'attachment', name: 'f.png', count: 1 },
    { kind: 'attachment', name: 'g.png', count: 1 },
  ]);
});

test('a malformed document is refused', () => {
  for (const value of [null, {}, { type: 'doc' }, doc(null), doc({ content: [] }), doc(p(7))])
    assert.throws(() => finishAdf(value));
});

test('the digest ignores the IDs each conversion makes up, and nothing else', () => {
  const a = doc({
    type: 'extension',
    attrs: { extensionKey: 'toc', localId: '1', parameters: { macroMetadata: { macroId: 'x' } } },
  });
  const b = doc({
    type: 'extension',
    attrs: { parameters: { macroMetadata: { macroId: 'y' } }, localId: '2', extensionKey: 'toc' },
  });
  assert.match(digest(a), /^[0-9a-f]{64}$/);
  assert.equal(digest(a), digest(b));
  assert.notEqual(digest(a), digest(doc({ type: 'extension', attrs: { extensionKey: 'tod' } })));
});

test('reports merge by kind and name; sizes count UTF-8 bytes', () => {
  assert.deepEqual(mergeReports([macro('a')], [macro('a', 2), macro('b')], []), [
    macro('a', 3),
    macro('b'),
  ]);
  assert.equal(byteLength('aé€😀'), 1 + 2 + 3 + 4);
});

test('a code block or table row Confluence keeps in the list or cell gets no blank line (measured)', () => {
  // Measured: as written, the block nests in the numbered step and the list goes on (1, 2); a
  // blank line restarts the numbering. A table cell's list ending in `|` keeps one table.
  for (const text of [
    '# step one\n{code}\nrun a\n{code}\n# step two',
    '# step one\n{noformat}\nrun a\n{noformat}\n# step two',
    '* one\n{code:sql}\nx\n{code}',
    '||Head||\n|* a\n* b|\n|next row|',
  ])
    assert.equal(prepareWiki(text).wiki, text);
  // Measured: a heading or a new table right after a list item still nests without one.
  assert.equal(prepareWiki('* a\n{code}x{code}\nh2. Head').wiki, '* a\n{code}x{code}\n\nh2. Head');
  assert.equal(prepareWiki('* a\n||H||\n|c|').wiki, '* a\n\n||H||\n|c|');
});

test('unsupported content with no text still shows that something was there', () => {
  const unsupported = (type, cxhtml) => ({
    type,
    attrs: {
      extensionType: 'com.atlassian.confluence.migration',
      extensionKey: '__confluenceADFMigrationUnsupportedContentInternalExtension__',
      parameters: { cxhtml },
    },
  });
  const { adf, report } = finishAdf(
    doc(
      p(t('Logo '), unsupported('inlineExtension', '<ac:image><ri:url /></ac:image>'), t(' here')),
      unsupported('extension', '<div></div>'),
    ),
  );
  assert.deepEqual(
    adf,
    doc(p(t('Logo '), t('[unsupported content]'), t(' here')), p(t('[unsupported content]'))),
  );
  assert.deepEqual(report, [{ kind: 'unsupported', name: 'content', count: 2 }]);
});

test('text recovered from storage format reads as it was written', () => {
  const unsupported = (cxhtml) => ({
    type: 'extension',
    attrs: {
      extensionType: 'com.atlassian.confluence.migration',
      extensionKey: '__confluenceADFMigrationUnsupportedContentInternalExtension__',
      parameters: { cxhtml },
    },
  });
  // Measured shape: CDATA holds the user's own text, entities and all; outside it, XML text.
  const { adf } = finishAdf(
    doc(unsupported('<p>a&nbsp;b &#8212; &#x41; <![CDATA[x&nbsp;&lt;b&gt;]]></p>')),
  );
  assert.deepEqual(adf, doc(p(t('a b — A x&nbsp;&lt;b&gt;'))));
});

test("a status the user wrote is kept, even one reading 'Unknown Attachment'", () => {
  // Measured: Confluence's own placeholder has no localId; a {status} macro has its macro ID.
  const mine = {
    type: 'status',
    attrs: { text: 'Unknown Attachment', color: 'neutral', style: 'bold', localId: 'm' },
  };
  const { adf, report } = finishAdf(doc(p(mine)));
  assert.deepEqual(adf, doc(p(mine)));
  assert.deepEqual(report, []);
});

test('a media group keeps only media; a placeholder for a lost one goes before it', () => {
  const real = { type: 'media', attrs: { type: 'file', id: 'abc', collection: 'c' } };
  const { adf, report } = finishAdf(
    doc({
      type: 'mediaGroup',
      content: [{ type: 'media', attrs: { id: 'UNKNOWN_MEDIA_ID', __fileName: 'a.pdf' } }, real],
    }),
  );
  assert.deepEqual(adf, doc(p(t('[attachment: a.pdf]')), { type: 'mediaGroup', content: [real] }));
  assert.deepEqual(report, [{ kind: 'attachment', name: 'a.pdf', count: 1 }]);
});

test('the digest ignores the made-up IDs where Confluence puts them, not a parameter of that name', () => {
  const page = (localId, macroId, parameter) =>
    doc({
      type: 'extension',
      attrs: {
        extensionKey: 'toc',
        localId,
        parameters: {
          macroParams: { localId: { value: parameter }, macroId: { value: parameter } },
          macroMetadata: { macroId: { value: macroId } },
        },
      },
    });
  assert.equal(digest(page('1', 'x', 'p')), digest(page('2', 'y', 'p')));
  assert.notEqual(digest(page('1', 'x', 'p')), digest(page('1', 'x', 'q')));
});
