// The one write, as a table: every answer Confluence or Forge can give to the create, crossed with
// every outcome of the read that follows an uncertain one. Expected results are written here from
// the spec's Writes table, not computed by the code under test. Every row asserts that the create
// request was sent exactly once (or never), and that nothing but reads followed it.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { confluenceContract } from './support/confluence-contract.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');
const { digest } = await import('../src/markup.ts');

const user = 'synthetic-user';
const context = {
  accountId: user,
  extension: {
    type: 'confluence:contentAction',
    content: { id: '100', type: 'page', subtype: null },
    space: { id: '42', key: 'TEST' },
  },
};
const base = 'https://example.atlassian.net/wiki';
const parent = {
  id: '100',
  title: 'Runbooks',
  spaceId: '42',
  status: 'current',
  parentId: '1',
  _links: { base, webui: '/spaces/TEST/pages/100/Runbooks' },
};
const adf = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }],
};
const page = {
  id: '200',
  title: 'Imported',
  spaceId: '42',
  status: 'current',
  parentId: '100',
  authorId: user,
  createdAt: '2026-11-22T10:00:00.000Z',
  _links: { base, webui: '/spaces/TEST/pages/200/Imported' },
};
const createPath = '/wiki/api/v2/pages';
const titled = '/wiki/api/v2/pages?space-id=42&title=Imported&status=current&limit=25';
const get = (path, body, more = {}) => ({ expect: { method: 'GET', path }, body, ...more });
const post = (path, body, more = {}) => ({ expect: { method: 'POST', path }, body, ...more });
const before = () => [
  get('/wiki/api/v2/pages/100', parent),
  get('/wiki/api/v2/spaces/42/operations', {
    operations: [{ operation: 'create', targetType: 'page' }],
  }),
  get(titled, { results: [], _links: { base } }),
  // Each conversion: the async task's start, then its result.
  post('/wiki/rest/api/contentbody/convert/async/storage?spaceKeyContext=TEST', { asyncId: 's1' }),
  get('/wiki/rest/api/contentbody/convert/async/s1', { status: 'COMPLETED', value: '<p>Body</p>' }),
  post('/wiki/rest/api/contentbody/convert/async/atlas_doc_format?spaceKeyContext=TEST', {
    asyncId: 'a1',
  }),
  get('/wiki/rest/api/contentbody/convert/async/a1', {
    status: 'COMPLETED',
    value: JSON.stringify(adf),
  }),
];
/** The second conversion's result: the converted page. */
const completed = (value) => ({ status: 'COMPLETED', value });
const resolvers = (sdk) =>
  registerResolvers({ ...sdk, appContext: () => ({ environmentType: 'DEVELOPMENT' }) });
const payload = { markup: 'Body', title: 'Imported', digest: digest(adf) };
const creates = (sdk) =>
  sdk.calls.filter((call) => call.method === 'POST' && call.path === createPath);
const writes = (sdk) =>
  sdk.calls.filter((call) => (call.method ?? 'GET') !== 'GET' && !call.path.includes('/convert/'));

const denied = "You don't have permission to add pages here.";
const refused = (status) => `Confluence refused the page (HTTP ${status}). Nothing was created.`;
const uncertain = { ok: true, value: { status: 'uncertain', title: 'Imported' } };
const createdAnswer = {
  ok: true,
  value: {
    status: 'created',
    title: 'Imported',
    url: `${base}/spaces/TEST/pages/200/Imported`,
  },
};
const transport = () => Error('socket hang up');

// [name, the answer to the create, what the resolver must say, reads allowed after the create]
const answers = [
  ['200 with the page', { status: 200, body: page }, createdAnswer, 0],
  ['201 with the page', { status: 201, body: page }, createdAnswer, 0],
  ['400', { status: 400, body: {} }, { ok: false, error: refused(400) }, 1],
  ['401', { status: 401, body: {} }, { ok: false, error: denied }, 0],
  ['403', { status: 403, body: {} }, { ok: false, error: denied }, 0],
  ['404', { status: 404, body: {} }, { ok: false, error: denied }, 0],
  ['409', { status: 409, body: {} }, { ok: false, error: refused(409) }, 1],
  [
    '413',
    { status: 413, body: {} },
    {
      ok: false,
      error: 'The converted page is too large for Confluence. Split the markup into several pages.',
    },
    0,
  ],
  [
    '429',
    { status: 429, body: {} },
    { ok: false, error: 'Confluence is busy (HTTP 429). Try again later. Nothing was created.' },
    0,
  ],
  [
    '429 with Retry-After',
    { status: 429, body: {}, headers: { 'Retry-After': '30' } },
    {
      ok: false,
      error: 'Confluence is busy (HTTP 429). Try again in 1 minute. Nothing was created.',
    },
    0,
  ],
  // May have landed: the spec lists 5xx, a timeout and a malformed success as "can't tell".
  ['408', { status: 408, body: {} }, uncertain, 0],
  ['500', { status: 500, body: {} }, uncertain, 0],
  ['502', { status: 502, body: {} }, uncertain, 0],
  ['503', { status: 503, body: {} }, uncertain, 0],
  ['504', { status: 504, body: {} }, uncertain, 0],
  ['200, unreadable body', { status: 200, invalidJson: true }, uncertain, 0],
  ['200, empty object', { status: 200, body: {} }, uncertain, 0],
  ['200, an array', { status: 200, body: [page] }, uncertain, 0],
  ['200, null', { status: 200, body: null }, uncertain, 0],
  // The page in this space under this parent is the page created, with the title Confluence stored.
  [
    '200, the title stored otherwise',
    { status: 200, body: { ...page, title: 'Imported  x' } },
    { ok: true, value: { ...createdAnswer.value, title: 'Imported  x' } },
    0,
  ],
  ['200, another space', { status: 200, body: { ...page, spaceId: '43' } }, uncertain, 0],
  ['200, another parent', { status: 200, body: { ...page, parentId: '101' } }, uncertain, 0],
  ['200, no parent', { status: 200, body: { ...page, parentId: undefined } }, uncertain, 0],
  ['200, no id', { status: 200, body: { ...page, id: undefined } }, uncertain, 0],
  ['204, no body', { status: 204, invalidJson: true }, uncertain, 0],
  ['transport error', transport(), uncertain, 0],
];

test('every answer to the create: what the user is told, one POST, nothing written after it', async () => {
  for (const [name, answer, expected, readsAfter] of answers) {
    const after = readsAfter ? [get(titled, { results: [], _links: { base } })] : [];
    const sdk = confluenceContract(...before(), answer, ...after);
    const result = await resolvers(sdk).create({ context, payload });
    assert.deepEqual(result, expected, name);
    assert.equal(creates(sdk).length, 1, `${name}: one create`);
    assert.equal(writes(sdk).length, 1, `${name}: no other write`);
    assert.equal(sdk.calls.length, 8 + readsAfter, `${name}: nothing sent after the answer`);
    sdk.assertDrained();
  }
});

test('the create request is the last thing sent and carries exactly the previewed page', async () => {
  const sdk = confluenceContract(...before(), { status: 200, body: page });
  await resolvers(sdk).create({ context, payload: { ...payload, title: '  Imported  ' } });
  const [sent] = creates(sdk);
  assert.equal(sdk.calls.at(-1), sent);
  assert.equal(sent.actor, 'asUser');
  assert.deepEqual(JSON.parse(sent.body), {
    spaceId: '42',
    status: 'current',
    title: 'Imported',
    parentId: '100',
    body: { representation: 'atlas_doc_format', value: JSON.stringify(adf) },
  });
});

// The read the UI makes after an uncertain answer, by title only: the create refuses a title
// already taken, so this user's page under this parent with the title is this import's.
const reconciled = [
  [
    'the page this import made',
    [page],
    { status: 'created', title: 'Imported', url: createdAnswer.value.url },
  ],
  ['no page', [], { status: 'absent', title: 'Imported' }],
  [
    'a page by someone else',
    [{ ...page, authorId: 'other' }],
    { status: 'taken', title: 'Imported' },
  ],
  [
    'a page under another parent',
    [{ ...page, parentId: '101' }],
    { status: 'taken', title: 'Imported' },
  ],
  [
    'the page, whatever the browser clock said',
    [{ ...page, createdAt: '2020-01-01T00:00:00.000Z' }],
    { status: 'created', title: 'Imported', url: createdAnswer.value.url },
  ],
  [
    'a page with no author or time',
    [{ ...page, authorId: undefined, createdAt: undefined }],
    { status: 'taken', title: 'Imported' },
  ],
  [
    'a page with another case',
    [{ ...page, title: 'IMPORTED' }],
    { status: 'absent', title: 'Imported' },
  ],
];
const unknown = [
  ['read refused', { status: 403, body: {} }],
  ['read unavailable', { status: 503, body: {} }],
  ['read unreadable', { status: 200, invalidJson: true }],
  ['a partial list', { status: 200, body: { results: [], _links: { base, next: '/next' } } }],
  ['a malformed page in the list', { status: 200, body: { results: [{ title: 'Imported' }] } }],
  ['transport error', transport()],
];

test('every uncertain create, then every reconcile outcome: one POST in total, the rest reads', async () => {
  const uncertainAnswers = answers.filter(([, , expected]) => expected === uncertain);
  assert.equal(uncertainAnswers.length, 15);
  for (const [name, answer] of uncertainAnswers) {
    for (const [found, results, value] of reconciled) {
      const sdk = confluenceContract(
        ...before(),
        answer,
        get(titled, { results, _links: { base } }),
      );
      const api = resolvers(sdk);
      assert.deepEqual(await api.create({ context, payload }), uncertain, name);
      const result = await api.reconcile({ context, payload: { title: 'Imported' } });
      assert.deepEqual(result, { ok: true, value }, `${name}, then ${found}`);
      assert.equal(creates(sdk).length, 1, `${name}, then ${found}`);
      assert.equal(writes(sdk).length, 1, `${name}, then ${found}`);
      sdk.assertDrained();
    }
    for (const [found, response] of unknown) {
      const sdk = confluenceContract(...before(), answer, response);
      const api = resolvers(sdk);
      await api.create({ context, payload });
      const result = await api.reconcile({ context, payload: { title: 'Imported' } });
      assert.equal(result.ok, false, `${name}, then ${found}`);
      assert.doesNotMatch(result.error, /created|wasn't/i, `${name}, then ${found}`);
      assert.equal(creates(sdk).length, 1, `${name}, then ${found}`);
      assert.equal(sdk.calls.length, 9, `${name}, then ${found}: one read, no retry`);
      sdk.assertDrained();
    }
  }
});

test('reconcile never writes, whatever it is sent', async () => {
  for (const extra of [{}, { digest: payload.digest }, { markup: 'Body' }, { create: 'true' }]) {
    const sdk = confluenceContract(get(titled, { results: [], _links: { base } }));
    await resolvers(sdk).reconcile({ context, payload: { title: 'Imported', ...extra } });
    assert.ok(sdk.calls.every((call) => (call.method ?? 'GET') === 'GET'));
  }
});

// Every request before the create, failing in every way, at every position: the create isn't sent.
const failures = [
  ['401', () => ({ status: 401, body: {} })],
  ['403', () => ({ status: 403, body: {} })],
  ['404', () => ({ status: 404, body: {} })],
  ['429', () => ({ status: 429, body: {} })],
  ['500', () => ({ status: 500, body: {} })],
  ['unreadable', () => ({ status: 200, invalidJson: true })],
  ['empty object', () => ({ status: 200, body: {} })],
  ['null', () => ({ status: 200, body: null })],
  ['transport error', transport],
];
const steps = [
  'parent read',
  'permission read',
  'title read',
  'first conversion start',
  'first conversion result',
  'second conversion start',
  'second conversion result',
];

test('a failure of any check or conversion, in any position, means the create is never sent', async () => {
  for (let at = 0; at < steps.length; at++)
    for (const [name, failure] of failures) {
      const sdk = confluenceContract(...before().slice(0, at), failure());
      const result = await resolvers(sdk).create({ context, payload });
      assert.equal(result.ok, false, `${steps[at]}: ${name}`);
      assert.equal(writes(sdk).length, 0, `${steps[at]}: ${name}`);
      assert.equal(sdk.calls.length, at + 1, `${steps[at]}: ${name}: nothing after the failure`);
      sdk.assertDrained();
    }
});

test('each check that says no, alone and whatever the later ones say, stops the create', async () => {
  const no = {
    'parent in another space': [0, { ...parent, spaceId: '43' }],
    'parent archived': [0, { ...parent, status: 'archived' }],
    'parent trashed': [0, { ...parent, status: 'trashed' }],
    'parent is a live doc': [0, { ...parent, subtype: 'live' }],
    'another page answered': [0, { ...parent, id: '101' }],
    'no create operation': [1, { operations: [{ operation: 'read', targetType: 'space' }] }],
    'create only for blog posts': [
      1,
      { operations: [{ operation: 'create', targetType: 'blogpost' }] },
    ],
    'delete only for pages': [1, { operations: [{ operation: 'delete', targetType: 'page' }] }],
    'title taken': [2, { results: [{ ...page, authorId: 'other' }], _links: { base } }],
    'title list partial': [2, { results: [], _links: { base, next: '/next' } }],
    'empty conversion': [6, completed(JSON.stringify({ type: 'doc', version: 1, content: [] }))],
    'conversion not a document': [6, completed(JSON.stringify({ type: 'paragraph', content: [] }))],
    'conversion not JSON': [6, completed('<p>Body</p>')],
    'conversion differs from the preview': [
      6,
      completed(JSON.stringify({ ...adf, content: [...adf.content, ...adf.content] })),
    ],
    'conversion failed': [6, { status: 'FAILED' }],
  };
  for (const [name, [at, body]] of Object.entries(no)) {
    const queue = before();
    queue[at] = { ...queue[at], body };
    // Everything up to and including the refusing answer is consumed; nothing after it is sent.
    const sdk = confluenceContract(...queue.slice(0, at + 1));
    const result = await resolvers(sdk).create({ context, payload });
    assert.equal(result.ok, false, name);
    assert.equal(writes(sdk).length, 0, name);
    assert.equal(sdk.calls.length, at + 1, name);
    sdk.assertDrained();
  }
  for (const [name, bad] of Object.entries({
    'no digest': { markup: 'Body', title: 'Imported' },
    'digest of another length': { ...payload, digest: payload.digest.slice(1) },
    'upper-case digest': { ...payload, digest: payload.digest.toUpperCase() },
    'a target in the payload': { ...payload, parentId: '100' },
    'blank title': { ...payload, title: ' ' },
    'blank markup': { ...payload, markup: '\n' },
  })) {
    const sdk = confluenceContract();
    assert.equal((await resolvers(sdk).create({ context, payload: bad })).ok, false, name);
    assert.equal(sdk.calls.length, 0, name);
  }
});
