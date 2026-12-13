// The digest that binds the created page to the previewed one. Stability: only what Confluence
// makes up on each conversion (`localId`, `macroId`) and key order may change without changing it.
// Sensitivity: every other change to the page, anywhere in it, changes it. Both are checked by
// walking a page with every kind of node, not by a few chosen examples.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { confluenceContract } from './support/confluence-contract.mjs';
const { digest } = await import('../src/markup.ts');
const { registerResolvers } = await import('../src/resolvers.ts');

const text = (value, marks) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
const page = () => ({
  type: 'doc',
  version: 1,
  content: [
    { type: 'heading', attrs: { level: 2, localId: 'h-1' }, content: [text('Title')] },
    {
      type: 'paragraph',
      attrs: { localId: 'p-1' },
      content: [
        text('plain '),
        text('bold', [{ type: 'strong' }]),
        text(' link', [{ type: 'link', attrs: { href: 'https://example.com/a' } }, { type: 'em' }]),
        text('red', [{ type: 'textColor', attrs: { color: '#ff0000' } }]),
        { type: 'mention', attrs: { id: 'abc', text: '@A', localId: 'm-1' } },
        { type: 'hardBreak' },
        { type: 'status', attrs: { text: 'DONE', color: 'green', localId: 's-1', style: '' } },
      ],
    },
    { type: 'codeBlock', attrs: { language: 'sql' }, content: [text('SELECT 1;\n  SELECT 2;')] },
    {
      type: 'bulletList',
      content: [
        { type: 'listItem', content: [{ type: 'paragraph', content: [text('one')] }] },
        { type: 'listItem', content: [{ type: 'paragraph', content: [text('two')] }] },
      ],
    },
    {
      type: 'table',
      attrs: { isNumberColumnEnabled: false, layout: 'default', localId: 't-1', width: 760 },
      content: [
        {
          type: 'tableRow',
          content: [
            {
              type: 'tableHeader',
              attrs: { colspan: 1, rowspan: 1 },
              content: [{ type: 'paragraph', content: [text('h')] }],
            },
            {
              type: 'tableCell',
              attrs: { colspan: 2, rowspan: 1 },
              content: [{ type: 'paragraph', content: [text('c')] }],
            },
          ],
        },
      ],
    },
    {
      type: 'panel',
      attrs: { panelType: 'info' },
      content: [{ type: 'paragraph', content: [text('note')] }],
    },
    {
      type: 'extension',
      attrs: {
        extensionType: 'com.atlassian.confluence.macro.core',
        extensionKey: 'toc',
        localId: 'e-1',
        parameters: {
          macroParams: { maxLevel: { value: '3' }, minLevel: { value: '1' } },
          macroMetadata: {
            macroId: { value: 'made-up' },
            schemaVersion: { value: '1' },
            title: 'Table of Contents',
          },
        },
      },
    },
    {
      type: 'mediaSingle',
      attrs: { layout: 'center' },
      content: [{ type: 'media', attrs: { type: 'external', url: 'https://example.com/a.png' } }],
    },
    { type: 'rule' },
  ],
});
const volatile = new Set(['localId', 'macroId']);

/** Every place in the page, as a path, with what is there. */
function* places(value, path = []) {
  yield [path, value];
  if (Array.isArray(value))
    for (const [i, item] of value.entries()) yield* places(item, [...path, i]);
  else if (value && typeof value === 'object')
    for (const key of Object.keys(value)) yield* places(value[key], [...path, key]);
}
const at = (root, path) => path.reduce((value, key) => value[key], root);
const change = (path, edit) => {
  const copy = page();
  const holder = at(copy, path.slice(0, -1));
  edit(holder, path.at(-1));
  return copy;
};
const isVolatile = (path) => path.some((key) => volatile.has(key));

test('a 64-character lower-case hex SHA-256, the same for the same page', () => {
  assert.match(digest(page()), /^[0-9a-f]{64}$/);
  assert.equal(digest(page()), digest(page()));
  assert.equal(digest(page()), digest(JSON.parse(JSON.stringify(page()))));
});

test('key order and the ids Confluence makes up never change the digest, at any depth', () => {
  const reversed = (value) =>
    Array.isArray(value)
      ? value.map(reversed)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .reverse()
              .map(([k, v]) => [k, reversed(v)]),
          )
        : value;
  assert.equal(digest(reversed(page())), digest(page()));
  let seen = 0;
  for (const [path] of places(page())) {
    if (!volatile.has(path.at(-1))) continue;
    seen++;
    assert.equal(
      digest(change(path, (holder, key) => (holder[key] = 'another'))),
      digest(page()),
      path.join('.'),
    );
    assert.equal(
      digest(change(path, (holder, key) => delete holder[key])),
      digest(page()),
      path.join('.'),
    );
  }
  assert.equal(seen, 7);
  // An id added where there was none.
  const added = page();
  added.content[2].attrs.localId = 'new';
  assert.equal(digest(added), digest(page()));
});

test('every other value in the page changes the digest when it changes', () => {
  const base = digest(page());
  let checked = 0;
  for (const [path, value] of places(page())) {
    if (!path.length || isVolatile(path)) continue;
    const name = path.join('.');
    const edits = [];
    if (typeof value === 'string')
      edits.push(
        (h, k) => (h[k] = `${value}x`),
        (h, k) =>
          (h[k] = value.toUpperCase() === value ? value.toLowerCase() + '!' : value.toUpperCase()),
        (h, k) => (h[k] = ` ${value}`),
      );
    if (typeof value === 'number')
      edits.push(
        (h, k) => (h[k] = value + 1),
        (h, k) => (h[k] = String(value)),
      );
    if (typeof value === 'boolean') edits.push((h, k) => (h[k] = !value));
    // Removed, emptied, or replaced by null.
    edits.push(
      (h, k) => (Array.isArray(h) ? h.splice(k, 1) : delete h[k]),
      (h, k) => (h[k] = null),
    );
    if (Array.isArray(value) && value.length > 1) {
      edits.push(
        (h, k) => h[k].reverse(),
        (h, k) => h[k].push(structuredClone(h[k][0])),
        (h, k) => h[k].pop(),
      );
    }
    if (Array.isArray(value)) edits.push((h, k) => (h[k] = { ...value }));
    for (const [i, edit] of edits.entries()) {
      assert.notEqual(digest(change(path, edit)), base, `${name} (edit ${i})`);
      checked++;
    }
  }
  assert.ok(checked > 400, String(checked));
});

test("a macro's _parentId, which Confluence adds on some conversions only, never changes the digest", () => {
  // Measured on development: two conversions of the same {toc}/{children}/{anchor}/{jira} markup,
  // one without `macroParams._parentId` and one with an ID of no visible content; on store
  // Confluence replaces it with the new page's own ID.
  const withParent = (value) => {
    const copy = page();
    copy.content[6].attrs.parameters.macroParams._parentId = { value };
    return copy;
  };
  assert.equal(digest(withParent('136581274')), digest(page()));
  assert.equal(digest(withParent('136581274')), digest(withParent('35127432')));
  // Any other parameter still counts.
  const other = page();
  other.content[6].attrs.parameters.macroParams.parentId = { value: '1' };
  assert.notEqual(digest(other), digest(page()));
});

test('text moved between neighbours, and nodes that only look alike, are different pages', () => {
  const doc = (...content) => ({ type: 'doc', version: 1, content });
  const p = (...content) => ({ type: 'paragraph', content });
  const pairs = [
    [doc(p(text('ab'), text('c'))), doc(p(text('a'), text('bc')))],
    [doc(p(text('a')), p(text('b'))), doc(p(text('a'), text('b')))],
    [doc(p(text('a'))), doc(p(text('a')), p())],
    [doc(p(text('a', []))), doc(p(text('a', [{ type: 'strong' }])))],
    [doc(p(text('1'))), doc(p({ type: 'text', text: 1 }))],
    [doc(p(text('a,b'))), doc(p(text('a'), text('b')))],
    [doc(p(text('"}],"x":[{"'))), doc(p(text('')))],
    [
      doc({ type: 'codeBlock', content: [text('a\nb')] }),
      doc({ type: 'codeBlock', content: [text('a\n b')] }),
    ],
    [doc(p(text('é'))), doc(p(text('é')))],
  ];
  for (const [a, b] of pairs) assert.notEqual(digest(a), digest(b), JSON.stringify([a, b]));
});

test('create refuses, without writing, a conversion that differs from the preview in any one place', async () => {
  const context = {
    accountId: 'synthetic-user',
    extension: {
      type: 'confluence:contentAction',
      content: { id: '100', type: 'page' },
      space: { id: '42', key: 'TEST' },
    },
  };
  const base = 'https://example.atlassian.net/wiki';
  // A page the third pass leaves as it is, so the digest sent is the digest of what is converted.
  const stable = () => {
    const doc = page();
    doc.content[2].content[0].text = 'SELECT 1;';
    return doc;
  };
  const queue = (converted) => [
    { body: { id: '100', title: 'Runbooks', spaceId: '42', status: 'current', _links: { base } } },
    { body: { operations: [{ operation: 'create', targetType: 'page' }] } },
    { body: { results: [], _links: { base } } },
    // Each conversion: the async task's start, then its result.
    { body: { asyncId: 's1' } },
    { body: { status: 'COMPLETED', value: '<p>x</p>' } },
    { body: { asyncId: 'a1' } },
    { body: { status: 'COMPLETED', value: JSON.stringify(converted) } },
  ];
  const run = async (converted, ...after) => {
    const sdk = confluenceContract(...queue(converted), ...after);
    const result = await registerResolvers({
      ...sdk,
      appContext: () => ({ environmentType: 'DEVELOPMENT' }),
    }).create({
      context,
      payload: { markup: 'x', title: 'Imported', digest: digest(stable()) },
    });
    return { result, sdk };
  };
  // The same page with other made-up ids is created.
  const same = stable();
  same.content[0].attrs.localId = 'other';
  same.content[6].attrs.parameters.macroMetadata.macroId.value = 'other';
  const ok = await run(same, {
    body: {
      id: '200',
      title: 'Imported',
      spaceId: '42',
      parentId: '100',
      status: 'current',
      _links: { base },
    },
  });
  assert.equal(ok.result.value?.status, 'created');
  assert.deepEqual(JSON.parse(JSON.parse(ok.sdk.calls.at(-1).body).body.value), same);
  let refused = 0;
  for (const [path, value] of places(stable())) {
    if (typeof value !== 'string' || isVolatile(path) || path.at(-1) === 'type') continue;
    const differs = stable();
    at(differs, path.slice(0, -1))[path.at(-1)] = `${value}x`;
    const { result, sdk } = await run(differs);
    assert.deepEqual(
      result,
      { ok: false, error: 'The preview is out of date. Preview again.' },
      path.join('.'),
    );
    // The three checks and the two conversions (start and result each); no create.
    assert.equal(sdk.calls.length, 7, path.join('.'));
    refused++;
  }
  assert.ok(refused > 20, String(refused));
});
