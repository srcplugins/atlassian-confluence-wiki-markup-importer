// The three passes as the resolver wires them around Confluence's two conversions. The existing
// boundary tests use answers no pass changes, so a resolver that skipped a pass, dropped a pass's
// report, or digested the page before finishing it would still pass them. Here each pass has
// something to do, and the expected request, page and report are written out by hand.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { confluenceContract } from './support/confluence-contract.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');

const context = {
  accountId: 'synthetic-user',
  extension: {
    type: 'confluence:contentAction',
    content: { id: '100', type: 'page' },
    space: { id: '42', key: 'TEST' },
  },
};
const base = 'https://example.atlassian.net/wiki';
const markup =
  '{html}x{html} [~accountid:abc123] and [~jsmith]\n!diagram.png!\n{code}\nSELECT 1;\n{code}';
const text = (value) => ({ type: 'text', text: value });
// What Confluence answers for the editor format: a code block with the line breaks next to the
// tags, text with a storage line break, an unsupported node, an attachment it couldn't place.
const fromConfluence = {
  type: 'doc',
  version: 1,
  content: [
    { type: 'paragraph', attrs: { localId: 'p1' }, content: [text(' first\nsecond ')] },
    { type: 'codeBlock', attrs: { localId: 'c1' }, content: [text('\nSELECT 1;\n')] },
    {
      type: 'extension',
      attrs: {
        extensionType: 'com.atlassian.confluence.migration',
        extensionKey: '__confluenceADFMigrationUnsupportedContentInternalExtension__',
        parameters: { cxhtml: '<p>kept &amp; shown</p>' },
      },
    },
    {
      type: 'paragraph',
      content: [{ type: 'status', attrs: { text: 'Unknown Attachment', __fileName: 'late.pdf' } }],
    },
  ],
};
const finished = {
  type: 'doc',
  version: 1,
  content: [
    { type: 'paragraph', attrs: { localId: 'p1' }, content: [text('first second')] },
    { type: 'codeBlock', attrs: { localId: 'c1' }, content: [text('SELECT 1;')] },
    { type: 'paragraph', content: [text('kept & shown')] },
    { type: 'paragraph', content: [text('[attachment: late.pdf]')] },
  ],
};
const report = [
  { kind: 'macro', name: 'html', count: 2 },
  { kind: 'username', name: 'jsmith', count: 1 },
  { kind: 'attachment', name: 'diagram.png', count: 1 },
  { kind: 'unsupported', name: 'content', count: 1 },
  { kind: 'attachment', name: 'late.pdf', count: 1 },
];
const byName = (a, b) => `${a.kind}:${a.name}`.localeCompare(`${b.kind}:${b.name}`);

test('preview and create run every pass, report what each lost, and send the finished page', async () => {
  // The storage answer is built from the placeholders the first pass put in the request.
  const storageFor = (wiki) => {
    const [id, name] = wiki.match(/and \S+|\} \S+/g).map((part) => part.split(' ')[1]);
    return `<p>{html}x{html} ${id} and ${name}</p><p><ac:image><ri:attachment ri:filename="diagram.png" /></ac:image></p>`;
  };
  const run = async (name, more, ...after) => {
    const sdk = confluenceContract(
      {
        body: { id: '100', title: 'Runbooks', spaceId: '42', status: 'current', _links: { base } },
      },
      { body: { operations: [{ operation: 'create', targetType: 'page' }] } },
      { body: { results: [], _links: { base } } },
    );
    // Answer the conversions from what was sent.
    const request = sdk.api.asUser().requestConfluence;
    const sent = [];
    const api = {
      ...sdk.api,
      asUser: () => ({
        requestConfluence: async (path, options) => {
          // Each conversion: the async task's start, then its result, done at once.
          const answer = (body) => ({ ok: true, status: 200, json: async () => body });
          if (path.includes('/convert/async/storage?')) {
            sent.push(JSON.parse(options.body));
            return answer({ asyncId: 's1' });
          }
          if (path.endsWith('/convert/async/s1'))
            return answer({ status: 'COMPLETED', value: storageFor(sent[0].value) });
          if (path.includes('/convert/async/atlas_doc_format?')) {
            sent.push(JSON.parse(options.body));
            return answer({ asyncId: 'a1' });
          }
          if (path.endsWith('/convert/async/a1'))
            return answer({ status: 'COMPLETED', value: JSON.stringify(fromConfluence) });
          if (options?.method === 'POST') {
            sent.push(JSON.parse(options.body));
            return { ok: true, status: 200, json: async () => after[0] };
          }
          return request(path, options);
        },
      }),
    };
    const result = await registerResolvers({
      ...sdk,
      api,
      appContext: () => ({ environmentType: 'DEVELOPMENT' }),
    })[name]({
      context,
      payload: { markup, title: 'Imported', ...more },
    });
    return { result, sent };
  };

  const previewed = await run('preview', {});
  assert.equal(previewed.result.ok, true, previewed.result.error);
  const [toStorage, toAdf] = previewed.sent;
  // First pass: the excluded macro escaped, the code body untouched, the mentions replaced.
  assert.equal(toStorage.representation, 'wiki');
  assert.match(
    toStorage.value,
    /^\\\{html\}x\\\{html\} \S+ and \S+\n!diagram\.png!\n\{code\}\nSELECT 1;\n\{code\}$/,
  );
  assert.ok(!toStorage.value.includes('[~'));
  // Second pass: the mention element, the user name as text, the attachment as a placeholder.
  assert.deepEqual(toAdf, {
    representation: 'storage',
    value:
      '<p>{html}x{html} <ac:link><ri:user ri:account-id="abc123" /></ac:link> and @jsmith</p><p>[attachment: diagram.png]</p>',
  });
  // Third pass, and every pass's report.
  assert.deepEqual(previewed.result.value.adf, finished);
  assert.deepEqual([...previewed.result.value.report].sort(byName), [...report].sort(byName));
  // The digest is of the page returned (the spec: canonical JSON without `localId` and `macroId`),
  // computed here by hand: keys sorted, the two ids left out.
  const canonical =
    '{"content":[' +
    '{"attrs":{},"content":[{"text":"first second","type":"text"}],"type":"paragraph"},' +
    '{"attrs":{},"content":[{"text":"SELECT 1;","type":"text"}],"type":"codeBlock"},' +
    '{"content":[{"text":"kept & shown","type":"text"}],"type":"paragraph"},' +
    '{"content":[{"text":"[attachment: late.pdf]","type":"text"}],"type":"paragraph"}' +
    '],"type":"doc","version":1}';
  assert.equal(previewed.result.value.digest, createHash('sha256').update(canonical).digest('hex'));

  const page = {
    id: '200',
    title: 'Imported',
    spaceId: '42',
    parentId: '100',
    status: 'current',
    _links: { base },
  };
  const created = await run('create', { digest: previewed.result.value.digest }, page);
  assert.equal(created.result.value?.status, 'created', created.result.error);
  assert.deepEqual(JSON.parse(created.sent[2].body.value), finished);
});
