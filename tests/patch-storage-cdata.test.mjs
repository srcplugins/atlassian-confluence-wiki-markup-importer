// The second pass on storage whose code bodies (CDATA) hold text that looks like markup. Confluence
// writes a code body as raw CDATA, line breaks next to the tags included (measured: a `{code}` block
// holding `<ac:image>` markup converts to exactly that text).
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
const { prepareWiki, patchStorage } = await import('../src/markup.ts');

const code = (body, name = 'code') =>
  `<ac:structured-macro ac:name="${name}" ac:schema-version="1" ac:macro-id="m1"><ac:plain-text-body><![CDATA[${body}]]></ac:plain-text-body></ac:structured-macro>`;

test('a placeholder inside a code body gets the pasted markup back, outside it becomes the mention', () => {
  const { wiki, mentions } = prepareWiki('[~accountid:abc] [~bob] [~a&b]');
  const [id, name, amp] = mentions.map((m) => m.token);
  assert.equal(wiki, `${id} ${name} ${amp}`);
  const { storage, report } = patchStorage(
    `${code(`${id} ${name} ${amp}`)}<p>${id} ${name} ${amp}</p>${code(name, 'noformat')}<a href="http://x/${amp}">${amp}</a>`,
    mentions,
  );
  assert.equal(
    storage,
    `${code('[~accountid:abc] [~bob] [~a&b]')}<p><ac:link><ri:user ri:account-id="abc" /></ac:link> @bob @a&amp;b</p>${code('[~bob]', 'noformat')}<a href="http://x/[~a&amp;b]">@a&amp;b</a>`,
  );
  assert.deepEqual(report, []);
});

test('text in a code body that the pass has no rule for is untouched', () => {
  for (const body of [
    '<p>paragraph</p> <b>bold</b> &amp; &lt;',
    '<ac:link><ri:user ri:account-id="abc" /></ac:link>',
    '<ac:link><ri:page ri:content-title="Home" /></ac:link>',
    '<span style="color: red;">x</span>',
    '<ac:image><ri:url ri:value="http://example.com/a.png" /></ac:image>',
    '@bob [attachment: a.png] #top',
    ']] > <![CDATA[',
  ])
    assert.deepEqual(patchStorage(code(body), []), { storage: code(body), report: [] }, body);
});

test('the rewrites apply outside code, between two code blocks, and leave both blocks alone', () => {
  const plain = code('SELECT * FROM t WHERE a < b AND c > d;');
  const between =
    '<p><span style="text-decoration: line-through; ">old</span> <ac:image><ri:attachment ri:filename="a.png" /></ac:image></p>';
  const { storage, report } = patchStorage(plain + between + plain, []);
  assert.equal(storage, `${plain}<p><s>old</s> [attachment: a.png]</p>${plain}`);
  assert.deepEqual(report, [{ kind: 'attachment', name: 'a.png', count: 1 }]);
});

test('the storage pass leaves a code body exactly as pasted', () => {
  for (const body of [
    '<span style="text-decoration: line-through; ">old</span>',
    '<span style="text-decoration: underline; ">new</span>',
    '\n<ac:image><ri:attachment ri:filename="x.png" /></ac:image>\n',
    '<ac:link><ri:attachment ri:filename="report.pdf" /></ac:link>',
    '<ac:link ac:anchor="top"></ac:link>',
    '<ac:structured-macro ac:name="code"><ac:parameter ac:name="">sql</ac:parameter></ac:structured-macro>',
  ])
    assert.deepEqual(patchStorage(code(body), []), { storage: code(body), report: [] }, body);
});

test('content between two code blocks survives the storage pass', () => {
  const storage =
    code('\nopen <ac:image><ri:attachment ri:filename="a.png">\n') +
    '\n<h1>Rollback steps</h1><p>Stop the service before restoring.</p>\n' +
    code('\n</ri:attachment></ac:image> tail\n');
  assert.deepEqual(patchStorage(storage, []), { storage, report: [] });
});

test('a struck phrase whose link text holds </span> stays balanced', () => {
  const link =
    '<ac:link><ri:page ri:content-title="P" /><ac:plain-text-link-body><![CDATA[x</span>y]]></ac:plain-text-link-body></ac:link>';
  assert.equal(
    patchStorage(`<p><span style="text-decoration: line-through; ">a ${link} b</span></p>`, [])
      .storage,
    `<p><s>a ${link} b</s></p>`,
  );
});

test('thousands of nested spans in a code body or in the page neither throw nor change code', () => {
  const strike = '<span style="text-decoration: line-through; ">';
  const deep = strike.repeat(7400) + 'x' + '</span>'.repeat(7400);
  assert.equal(patchStorage(code(deep), []).storage, code(deep));
  assert.equal(
    patchStorage(`<p>${deep}</p>`, []).storage,
    `<p>${'<s>'.repeat(7400)}x${'</s>'.repeat(7400)}</p>`,
  );
});

test('a mention in a macro parameter or a link body gets its markup back as text', () => {
  const { mentions } = prepareWiki('[~accountid:abc] [~bob]');
  const [id, name] = mentions.map((m) => m.token);
  const { storage } = patchStorage(
    `<ac:structured-macro ac:name="panel" ac:schema-version="1"><ac:parameter ac:name="title">Owner ${id} ${name}</ac:parameter><ac:rich-text-body><p>${id}</p></ac:rich-text-body></ac:structured-macro>` +
      `<ac:link><ri:page ri:content-title="P" /><ac:link-body>by ${id}</ac:link-body></ac:link>`,
    mentions,
  );
  assert.equal(
    storage,
    '<ac:structured-macro ac:name="panel" ac:schema-version="1"><ac:parameter ac:name="title">Owner [~accountid:abc] [~bob]</ac:parameter><ac:rich-text-body><p><ac:link><ri:user ri:account-id="abc" /></ac:link></p></ac:rich-text-body></ac:structured-macro>' +
      '<ac:link><ri:page ri:content-title="P" /><ac:link-body>by [~accountid:abc]</ac:link-body></ac:link>',
  );
});

test('the code language is named even when a parameter value mentions its name', () => {
  const macro = (parameters) =>
    `<ac:structured-macro ac:name="code" ac:schema-version="1">${parameters}<ac:plain-text-body><![CDATA[x]]></ac:plain-text-body></ac:structured-macro>`;
  assert.equal(
    patchStorage(
      macro(
        '<ac:parameter ac:name="">sql</ac:parameter><ac:parameter ac:name="title">see ac:name="language"</ac:parameter>',
      ),
      [],
    ).storage,
    macro(
      '<ac:parameter ac:name="language">sql</ac:parameter><ac:parameter ac:name="title">see ac:name="language"</ac:parameter>',
    ),
  );
});

test('an attachment link keeps its text before the placeholder', () => {
  const { storage, report } = patchStorage(
    '<p>See <ac:link><ri:attachment ri:filename="design.pdf" /><ac:plain-text-link-body><![CDATA[the <full> design]]></ac:plain-text-link-body></ac:link> and <ac:link><ri:attachment ri:filename="b.pdf" /><ac:link-body><strong>bold</strong></ac:link-body></ac:link>.</p>',
    [],
  );
  assert.equal(
    storage,
    '<p>See the &lt;full&gt; design [attachment: design.pdf] and <strong>bold</strong> [attachment: b.pdf].</p>',
  );
  assert.deepEqual(report, [
    { kind: 'attachment', name: 'design.pdf', count: 1 },
    { kind: 'attachment', name: 'b.pdf', count: 1 },
  ]);
});

test('a user name put back into a link text before "]>" keeps the text in one CDATA section', () => {
  const { wiki, mentions } = prepareWiki('[~bob]]>');
  const [token] = mentions.map((m) => m.token);
  assert.equal(wiki, `${token}]>`);
  const link = (text) =>
    `<p><ac:link><ri:page ri:content-title="x" /><ac:plain-text-link-body>${text}</ac:plain-text-link-body></ac:link></p>`;
  const { storage } = patchStorage(link(`<![CDATA[${token}]><b>not markup</b>]]>`), mentions);
  // `[~bob]` followed by `]>` would close the section early: the `]]>` is split across two.
  assert.equal(storage, link('<![CDATA[[~bob]]]]><![CDATA[><b>not markup</b>]]>'));
  const texts = [...storage.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map((m) => m[1]).join('');
  assert.equal(texts, '[~bob]]><b>not markup</b>');
  assert.equal(storage.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').includes('<b>'), false);
});
