// The resolvers at Forge's boundary: the exact Confluence requests each one sends as the user,
// what it refuses before sending anything, and how every answer of the one write is reported.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { confluenceContract } from './support/confluence-contract.mjs';
import { assertEnvelopeReader, assertResolversCalled } from './support/contracts.mjs';
const { registerResolvers: register } = await import('../src/resolvers.ts');
const { readCreate, readPreview, readReconcile } = await import('../src/client.ts');
const { digest } = await import('../src/markup.ts');
// A development installation without a license object; tests/license.test.mjs covers every state.
const development = { environmentType: 'DEVELOPMENT' };
const resolvers = (sdk, clock = undefined) =>
  register({ ...sdk, ...(clock && { clock }), appContext: () => development });

const user = 'synthetic-user';
const extension = {
  type: 'confluence:contentAction',
  content: { id: '100', type: 'page', subtype: null },
  space: { id: '42', key: 'TEST' },
};
const context = { accountId: user, extension };
const base = 'https://example.atlassian.net/wiki';
const parent = {
  id: '100',
  title: 'Runbooks',
  spaceId: '42',
  status: 'current',
  parentId: '1',
  authorId: 'someone',
  createdAt: '2026-01-01T00:00:00.000Z',
  _links: { base, webui: '/spaces/TEST/pages/100/Runbooks' },
};
const markup = 'h1. Title\n\n{html}x{html}';
// The converter's answers, as measured: storage format, then the editor format as a JSON string.
const storage = '<h1>Title</h1><p>{html}x{html}</p>';
const adf = {
  type: 'doc',
  version: 1,
  content: [
    {
      type: 'heading',
      attrs: { level: 1, localId: 'a' },
      content: [{ type: 'text', text: 'Title' }],
    },
    { type: 'paragraph', content: [{ type: 'text', text: '{html}x{html}' }] },
  ],
};
const report = [{ kind: 'macro', name: 'html', count: 2 }];
const pageDigest = digest(adf);
const created = {
  id: '200',
  title: 'Imported',
  spaceId: '42',
  status: 'current',
  parentId: '100',
  authorId: user,
  createdAt: '2026-11-22T10:00:00.000Z',
  _links: { base, webui: '/spaces/TEST/pages/200/Imported' },
};

const get = (path, body, more = {}) => ({ expect: { method: 'GET', path }, body, ...more });
const post = (path, body, more = {}) => ({ expect: { method: 'POST', path }, body, ...more });
const titleQuery = (title = 'Imported') =>
  `/wiki/api/v2/pages?space-id=42&title=${encodeURIComponent(title).replace(/%20/g, '+')}&status=current&limit=25`;
const checks = (titled = []) => [
  get('/wiki/api/v2/pages/100', parent),
  get('/wiki/api/v2/spaces/42/operations', {
    operations: [
      { operation: 'read', targetType: 'space' },
      { operation: 'create', targetType: 'page' },
    ],
  }),
  get(titleQuery(), { results: titled, _links: { base } }),
];
// Confluence's async conversion, as measured: the POST answers a task id (colons and all), and the
// result read answers the task's status and, once COMPLETED, the converted value.
const taskId = (to) => `712020:task-${to}_-1_2`;
const taskPath = (to) =>
  `/wiki/rest/api/contentbody/convert/async/${encodeURIComponent(taskId(to))}`;
const started = (to, query = 'spaceKeyContext=TEST') =>
  post(`/wiki/rest/api/contentbody/convert/async/${to}?${query}`, { asyncId: taskId(to) });
const polled = (to, body) => get(taskPath(to), body);
const conversion = (to, value, query) => [
  started(to, query),
  polled(to, { status: 'COMPLETED', representation: to, value }),
];
const conversions = (value = adf, query = undefined) => [
  ...conversion('storage', storage, query),
  ...conversion('atlas_doc_format', JSON.stringify(value), query),
];
const read = { method: 'GET', headers: { Accept: 'application/json' } };
const json = { Accept: 'application/json', 'Content-Type': 'application/json' };
/** A clock that only moves when the app waits, so a poll bound is a count of host calls. */
const fakeClock = () => {
  const clock = { at: 0, waits: [] };
  return Object.assign(clock, {
    now: () => clock.at,
    sleep: async (ms) => {
      clock.waits.push(ms);
      clock.at += ms;
    },
  });
};

test('preview checks the page and the permission, then converts twice, as the user', async () => {
  const sdk = confluenceContract(...checks(), ...conversions());
  const answer = await resolvers(sdk).preview({
    context,
    payload: { markup, title: '  Imported ' },
  });
  assert.deepEqual(answer, {
    ok: true,
    value: {
      title: 'Imported',
      parent: 'Runbooks',
      spaceKey: 'TEST',
      adf,
      report,
      digest: pageDigest,
    },
  });
  assert.deepEqual(sdk.calls, [
    { actor: 'asUser', path: '/wiki/api/v2/pages/100', ...read },
    { actor: 'asUser', path: '/wiki/api/v2/spaces/42/operations', ...read },
    { actor: 'asUser', path: titleQuery(), ...read },
    // Only the async route: the synchronous convert/{to} route is deprecated (kntr).
    {
      actor: 'asUser',
      path: '/wiki/rest/api/contentbody/convert/async/storage?spaceKeyContext=TEST',
      method: 'POST',
      headers: json,
      body: JSON.stringify({ value: 'h1. Title\n\n\\{html}x\\{html}', representation: 'wiki' }),
    },
    {
      actor: 'asUser',
      path: '/wiki/rest/api/contentbody/convert/async/712020%3Atask-storage_-1_2',
      ...read,
    },
    {
      actor: 'asUser',
      path: '/wiki/rest/api/contentbody/convert/async/atlas_doc_format?spaceKeyContext=TEST',
      method: 'POST',
      headers: json,
      body: JSON.stringify({ value: storage, representation: 'storage' }),
    },
    {
      actor: 'asUser',
      path: '/wiki/rest/api/contentbody/convert/async/712020%3Atask-atlas_doc_format_-1_2',
      ...read,
    },
  ]);
  sdk.assertDrained();
});

test('create sends the previewed page once, under the page it was opened from', async () => {
  const sdk = confluenceContract(
    ...checks(),
    ...conversions({
      ...adf,
      content: [{ ...adf.content[0], attrs: { level: 1, localId: 'b' } }, adf.content[1]],
    }),
    post('/wiki/api/v2/pages', created),
  );
  const answer = await resolvers(sdk).create({
    context,
    payload: { markup, title: 'Imported', digest: pageDigest },
  });
  assert.deepEqual(answer, {
    ok: true,
    value: {
      status: 'created',
      title: 'Imported',
      url: `${base}/spaces/TEST/pages/200/Imported`,
    },
  });
  const write = sdk.calls.at(-1);
  assert.deepEqual(
    { ...write, body: JSON.parse(write.body) },
    {
      actor: 'asUser',
      path: '/wiki/api/v2/pages',
      method: 'POST',
      headers: json,
      body: {
        spaceId: '42',
        status: 'current',
        title: 'Imported',
        parentId: '100',
        body: {
          representation: 'atlas_doc_format',
          value: JSON.stringify({
            ...adf,
            content: [{ ...adf.content[0], attrs: { level: 1, localId: 'b' } }, adf.content[1]],
          }),
        },
      },
    },
  );
  // Three reads, two conversions of a start and a result read each, and the one write.
  assert.equal(sdk.calls.length, 8);
  sdk.assertDrained();
});

test('the space overview starts an import under the home page', async () => {
  const overview = {
    ...context,
    extension: { ...extension, content: { id: '100', type: 'space' } },
  };
  const sdk = confluenceContract(...checks(), ...conversions());
  assert.equal(
    (await resolvers(sdk).preview({ context: overview, payload: { markup, title: 'Imported' } }))
      .ok,
    true,
  );
  sdk.assertDrained();
});

test('refuses a missing user, another place, a blog post, a live doc or a caller-chosen target before any request', async () => {
  const payload = { markup, title: 'Imported' };
  const at = (change) => ({ ...context, extension: { ...extension, ...change } });
  for (const [request, message] of [
    [null, /^Open this from a Confluence page\.$/],
    [{ context: { extension }, payload }, /^Open this from a Confluence page\.$/],
    [{ context: { ...context, accountId: ' ' }, payload }, /^Open this from a Confluence page\.$/],
    [{ context: at({ space: { id: '42' } }), payload }, /^Open this from a Confluence page\.$/],
    [
      { context: at({ space: { id: '42', key: '../X' } }), payload },
      /^Open this from a Confluence page\.$/,
    ],
    [
      { context: at({ space: { id: '4 2', key: 'TEST' } }), payload },
      /^Open this from a Confluence page\.$/,
    ],
    [
      { context: at({ content: { id: '100/../7', type: 'page' } }), payload },
      /^Open this from a Confluence page\.$/,
    ],
    [
      { context: { ...context, extension: { project: { id: '42' } } }, payload },
      /^Open this from a Confluence page\.$/,
    ],
    [
      { context: at({ content: { id: '100', type: 'blogpost' } }), payload },
      /^Wiki markup import works from pages\.$/,
    ],
    [
      { context: at({ content: { id: '100', type: 'page', subtype: 'live' } }), payload },
      /^Wiki markup import works from pages\.$/,
    ],
    [{ context, payload: null }, /^This operation accepts only the fields the dialog sends\.$/],
    [
      { context, payload: { ...payload, parentId: '7' } },
      /^This operation accepts only the fields the dialog sends\.$/,
    ],
    [
      { context, payload: { ...payload, spaceId: '43' } },
      /^This operation accepts only the fields the dialog sends\.$/,
    ],
    [
      { context, payload: { markup: 1, title: 'x' } },
      /^This operation accepts only the fields the dialog sends\.$/,
    ],
    [{ context, payload: { markup, title: '  ' } }, /^Enter a title for the new page\.$/],
    [
      { context, payload: { markup, title: 'T'.repeat(256) } },
      /^The title is longer than 255 characters\.$/,
    ],
    [{ context, payload: { markup: ' \n', title: 'x' } }, /^Paste the wiki markup to import\.$/],
    // 400 KB of UTF-8, counted in bytes: 136,534 three-byte characters are 409,602 bytes.
    [
      { context, payload: { markup: '€'.repeat(136_534), title: 'x' } },
      /^The markup is larger than 400 KB\. Split it into several pages\.$/,
    ],
  ]) {
    const sdk = confluenceContract();
    const answer = await resolvers(sdk).preview(request);
    assert.equal(answer.ok, false, JSON.stringify(request)?.slice(0, 200));
    assert.match(answer.error, message);
    assert.equal(sdk.calls.length, 0);
  }
  // Just under the limit is converted.
  const sdk = confluenceContract(...checks(), ...conversions());
  const answer = await resolvers(sdk).preview({
    context,
    payload: { markup: '€'.repeat(136_533), title: 'Imported' },
  });
  assert.equal(answer.ok, true);
});

test('create and reconcile accept only their own fields', async () => {
  for (const [name, payload] of [
    ['create', { markup, title: 'Imported' }],
    ['create', { markup, title: 'Imported', digest: pageDigest, parentId: '7' }],
    ['reconcile', {}],
    ['reconcile', { title: 'Imported', since: '2026-01-01' }],
    ['reconcile', { title: 'Imported', spaceId: '43' }],
  ]) {
    const sdk = confluenceContract();
    assert.equal((await resolvers(sdk)[name]({ context, payload })).ok, false);
    assert.equal(sdk.calls.length, 0);
  }
});

test("refuses a parent the user can't add to, and a title already taken, before converting", async () => {
  const operations = (list) => get('/wiki/api/v2/spaces/42/operations', { operations: list });
  const denied = /^You don't have permission to add pages here\.$/;
  for (const [responses, message] of [
    [
      [{ status: 404 }],
      /^Confluence refused the request \(HTTP 404\)\. Check your Confluence access\.$/,
    ],
    [[get('/wiki/api/v2/pages/100', { ...parent, spaceId: '43' })], denied],
    [[get('/wiki/api/v2/pages/100', { ...parent, status: 'draft' })], denied],
    [
      [get('/wiki/api/v2/pages/100', { ...parent, subtype: 'live' })],
      /^Wiki markup import works from pages\.$/,
    ],
    [
      [get('/wiki/api/v2/pages/100', { ...parent, id: '101' })],
      /^Confluence returned unreadable data\.$/,
    ],
    [
      [
        checks()[0],
        operations([
          { operation: 'read', targetType: 'space' },
          { operation: 'create', targetType: 'blogpost' },
        ]),
      ],
      denied,
    ],
    [[checks()[0], { body: { results: [] } }], /^Confluence returned unreadable data\.$/],
    [
      [...checks([{ ...created, id: '300' }])],
      /^A page titled "Imported" already exists in this space\. Choose another title\.$/,
    ],
    // A partial title lookup isn't an answer.
    [
      [
        ...checks().slice(0, 2),
        get(titleQuery(), { results: [], _links: { next: '/wiki/api/v2/pages?cursor=x' } }),
      ],
      /^Confluence returned unreadable data\.$/,
    ],
    [
      [...checks().slice(0, 2), get(titleQuery(), { results: [{ ...created, spaceId: '43' }] })],
      /^Confluence returned unreadable data\.$/,
    ],
  ]) {
    const sdk = confluenceContract(...responses);
    const answer = await resolvers(sdk).preview({
      context,
      payload: { markup, title: 'Imported' },
    });
    assert.equal(answer.ok, false);
    assert.match(answer.error, message);
    assert.equal(sdk.calls.length, responses.length);
    assert.ok(sdk.calls.every((call) => call.method === 'GET'));
  }
  // Another title that only matches the lookup's own rules doesn't count.
  const sdk = confluenceContract(...checks([{ ...created, title: 'imported' }]), ...conversions());
  assert.equal(
    (await resolvers(sdk).preview({ context, payload: { markup, title: 'Imported' } })).ok,
    true,
  );
});

test('each conversion failure is its own message, and nothing after it is sent', async () => {
  const unavailable = (status) =>
    new RegExp(
      `^Confluence's conversion route is unavailable \\(HTTP ${status}\\)\\. Nothing was imported\\.$`,
    );
  const failed =
    /^Confluence couldn't convert this markup\. Try again, or report what you pasted\.$/;
  const unreadable = /^Confluence returned unreadable data\.$/;
  // The conversion's start refused: one request after the checks.
  for (const [response, message] of [
    [
      { status: 500 },
      /^Confluence couldn't convert this markup \(HTTP 500\)\. Try again, or report what you pasted\.$/,
    ],
    [{ status: 400 }, /^Confluence couldn't convert this markup \(HTTP 400\)\.$/],
    [
      { status: 413 },
      /^The markup is too large for Confluence to convert\. Split it into smaller imports\.$/,
    ],
    // Worded from Confluence's own Retry-After, never a promised wait.
    [{ status: 429 }, /^Confluence is busy \(HTTP 429\)\. Try again later\.$/],
    [
      { status: 429, headers: { 'Retry-After': '90' } },
      /^Confluence is busy \(HTTP 429\)\. Try again in 2 minutes\.$/,
    ],
    [
      { status: 403 },
      /^Confluence refused the request \(HTTP 403\)\. Check your Confluence access\.$/,
    ],
    // The route gone, by name, not as a generic failure.
    [{ status: 404 }, unavailable(404)],
    [{ status: 410 }, unavailable(410)],
    [{ invalidJson: true }, unreadable],
    [{ body: {} }, unreadable],
    [{ body: { asyncId: 7 } }, unreadable],
    [{ body: { asyncId: '../pages/1' } }, unreadable],
    [Error('PRIVATE'), /^Confluence connection failed\. Try again\.$/],
  ]) {
    const sdk = confluenceContract(...checks(), response);
    const answer = await resolvers(sdk, fakeClock()).preview({
      context,
      payload: { markup, title: 'Imported' },
    });
    assert.equal(answer.ok, false);
    assert.match(answer.error, message);
    assert.doesNotMatch(answer.error, /PRIVATE/);
    assert.equal(sdk.calls.length, 4);
  }
  // The result read refused, failed or unreadable: one more request, then nothing.
  for (const [response, message] of [
    [{ status: 404 }, unavailable(404)],
    [{ status: 410 }, unavailable(410)],
    [
      { status: 403 },
      /^Confluence refused the request \(HTTP 403\)\. Check your Confluence access\.$/,
    ],
    [{ status: 503 }, /^Confluence couldn't convert this markup \(HTTP 503\)\./],
    // An unknown macro: the sync route's 500, measured as FAILED here.
    [{ body: { status: 'FAILED', error: 'PRIVATE detail' } }, failed],
    [{ body: { status: 'COMPLETED' } }, unreadable],
    [{ body: { status: 'COMPLETED', value: 7 } }, unreadable],
    [{ body: { status: 'SOMETHING' } }, unreadable],
    [{ invalidJson: true }, unreadable],
    [Error('PRIVATE'), /^Confluence connection failed\. Try again\.$/],
  ]) {
    const sdk = confluenceContract(
      ...checks(),
      started('storage'),
      response instanceof Error
        ? response
        : { expect: { method: 'GET', path: taskPath('storage') }, ...response },
    );
    const answer = await resolvers(sdk, fakeClock()).preview({
      context,
      payload: { markup, title: 'Imported' },
    });
    assert.equal(answer.ok, false);
    assert.match(answer.error, message);
    assert.doesNotMatch(answer.error, /PRIVATE/);
    assert.equal(sdk.calls.length, 5);
    sdk.assertDrained();
  }
  for (const [value, message] of [
    ['not json', /^Confluence returned unreadable data\.$/],
    [JSON.stringify({ type: 'paragraph' }), /^Confluence returned unreadable data\.$/],
    [
      JSON.stringify({ type: 'doc', version: 1, content: [7] }),
      /^Confluence returned unreadable data\.$/,
    ],
    [
      JSON.stringify({ type: 'doc', version: 1, content: [] }),
      /^The markup converts to an empty page\.$/,
    ],
    [
      JSON.stringify({
        type: 'doc',
        version: 1,
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(4.5 * 1024 * 1024) }] },
        ],
      }),
      /^The converted page is too large \(4\.5 MB; the limit is 4\.5 MB\)\. Split the markup into several pages\.$/,
    ],
  ]) {
    const sdk = confluenceContract(
      ...checks(),
      ...conversion('storage', storage),
      ...conversion('atlas_doc_format', value),
    );
    const answer = await resolvers(sdk).preview({
      context,
      payload: { markup, title: 'Imported' },
    });
    assert.equal(answer.ok, false);
    assert.match(answer.error, message);
    sdk.assertDrained();
  }
});

test('a conversion still running is read again after a wait, and one that runs too long fails by name', async () => {
  // Queued and working, then done: the result is read three times, 300 ms apart.
  const clock = fakeClock();
  const sdk = confluenceContract(
    ...checks(),
    started('storage'),
    polled('storage', { status: 'QUEUED' }),
    polled('storage', { status: 'WORKING' }),
    polled('storage', { status: 'COMPLETED', value: storage }),
    ...conversion('atlas_doc_format', JSON.stringify(adf)),
  );
  const answer = await resolvers(sdk, clock).preview({
    context,
    payload: { markup, title: 'Imported' },
  });
  assert.equal(answer.ok, true);
  assert.deepEqual(clock.waits, [300, 300]);
  sdk.assertDrained();

  // Each conversion has 8 seconds, so two of them, the reads and the create stay inside Forge's
  // 25-second invocation limit: 27 reads of a task that never finishes, then a named failure.
  const slow = fakeClock();
  const reads = Array.from({ length: 27 }, () => polled('storage', { status: 'WORKING' }));
  const stuck = confluenceContract(...checks(), started('storage'), ...reads);
  const failed = await resolvers(stuck, slow).preview({
    context,
    payload: { markup, title: 'Imported' },
  });
  assert.deepEqual(failed, {
    ok: false,
    error:
      'Confluence took too long to convert this markup. Nothing was imported. Try again, or split it into smaller imports.',
  });
  stuck.assertDrained();
  assert.ok(slow.at <= 8_000);
});

test('a create whose conversion differs from the preview is refused, and nothing is written', async () => {
  for (const sent of ['0'.repeat(64), 'not-a-digest']) {
    const changed = { ...adf, content: [adf.content[0]] };
    const responses = sent === 'not-a-digest' ? [] : [...checks(), ...conversions(changed)];
    const sdk = confluenceContract(...responses);
    const answer = await resolvers(sdk).create({
      context,
      payload: { markup, title: 'Imported', digest: sent },
    });
    assert.deepEqual(answer, { ok: false, error: 'The preview is out of date. Preview again.' });
    assert.ok(sdk.calls.every((call) => call.path !== '/wiki/api/v2/pages'));
    sdk.assertDrained();
  }
});

test('each answer to the create is reported for what it proves, and the create is never sent twice', async () => {
  const createWith = async (answer, ...after) => {
    const sdk = confluenceContract(...checks(), ...conversions(), answer, ...after);
    const result = await resolvers(sdk).create({
      context,
      payload: { markup, title: 'Imported', digest: pageDigest },
    });
    assert.equal(
      sdk.calls.filter((call) => call.method === 'POST' && call.path === '/wiki/api/v2/pages')
        .length,
      1,
    );
    sdk.assertDrained();
    return result;
  };
  const uncertain = { ok: true, value: { status: 'uncertain', title: 'Imported' } };
  // Refused before anything changed.
  for (const [status, error] of [
    [401, "You don't have permission to add pages here."],
    [403, "You don't have permission to add pages here."],
    [404, "You don't have permission to add pages here."],
    [413, 'The converted page is too large for Confluence. Split the markup into several pages.'],
    [429, 'Confluence is busy (HTTP 429). Try again later. Nothing was created.'],
  ])
    assert.deepEqual(await createWith({ status, body: { errors: [{ title: 'PRIVATE' }] } }), {
      ok: false,
      error,
    });
  // A 400 or 409 for a title someone took since the check, found by a read.
  for (const status of [400, 409]) {
    assert.deepEqual(
      await createWith(
        { status },
        get(titleQuery(), { results: [{ ...created, authorId: 'other' }] }),
      ),
      {
        ok: false,
        error: 'A page titled "Imported" already exists in this space. Choose another title.',
      },
    );
    assert.deepEqual(await createWith({ status }, get(titleQuery(), { results: [] })), {
      ok: false,
      error: `Confluence refused the page (HTTP ${status}). Nothing was created.`,
    });
    assert.deepEqual(await createWith({ status }, { status: 500 }), {
      ok: false,
      error: `Confluence refused the page (HTTP ${status}). Nothing was created.`,
    });
  }
  // No proof either way: the UI reconciles by a read.
  for (const answer of [
    { status: 500 },
    { status: 502 },
    { status: 200, invalidJson: true },
    { status: 200, body: { id: '200' } },
    { status: 200, body: { ...created, spaceId: '43' } },
    { status: 200, body: { ...created, parentId: undefined } },
    Error('socket hang up'),
  ])
    assert.deepEqual(await createWith(answer), uncertain, JSON.stringify(answer));
  // A link only to Confluence's own address.
  for (const links of [
    { base: 'javascript:alert(1)', webui: '/x' },
    { base, webui: '//evil.example' },
    {},
  ])
    assert.deepEqual(await createWith({ body: { ...created, _links: links } }), {
      ok: true,
      value: { status: 'created', title: 'Imported', url: null },
    });
});

test('reconcile finds the page this import made, another page with the title, or none', async () => {
  const reconcile = async (results) => {
    const sdk = confluenceContract(get(titleQuery(), { results, _links: { base } }));
    const answer = await resolvers(sdk).reconcile({ context, payload: { title: 'Imported' } });
    assert.ok(sdk.calls.every((call) => call.method === 'GET'));
    sdk.assertDrained();
    return answer;
  };
  assert.deepEqual(await reconcile([created]), {
    ok: true,
    value: {
      status: 'created',
      title: 'Imported',
      url: `${base}/spaces/TEST/pages/200/Imported`,
    },
  });
  assert.deepEqual(await reconcile([]), {
    ok: true,
    value: { status: 'absent', title: 'Imported' },
  });
  for (const other of [
    { ...created, authorId: 'other' },
    { ...created, authorId: undefined },
    { ...created, parentId: '101' },
  ])
    assert.deepEqual(await reconcile([other]), {
      ok: true,
      value: { status: 'taken', title: 'Imported' },
    });
  const sdk = confluenceContract({ status: 503 });
  assert.deepEqual(await resolvers(sdk).reconcile({ context, payload: { title: 'Imported' } }), {
    ok: false,
    error: 'Confluence is unavailable (HTTP 503). Try again later.',
  });
});

test("Forge's missing-access error leaves the resolver so Forge can prompt for access", async () => {
  // Shape from @forge/api: NeedsAuthenticationError sets this name (out/api/errors.js).
  const consent = () =>
    Object.assign(new Error('Authentication Required'), { name: 'NEEDS_AUTHENTICATION_ERR' });
  for (const responses of [
    [consent()],
    [...checks(), consent()],
    // While reading a conversion's result.
    [...checks(), started('storage'), consent()],
    [...checks(), ...conversions(), consent()],
  ]) {
    const error = responses.at(-1);
    const sdk = confluenceContract(...responses);
    const run = responses.length === 8 ? 'create' : 'preview';
    await assert.rejects(
      resolvers(sdk)[run]({
        context,
        payload: { markup, title: 'Imported', ...(run === 'create' ? { digest: pageDigest } : {}) },
      }),
      (thrown) => thrown === error,
    );
  }
});

test('the UI reads only well-formed answers', () => {
  const preview = {
    title: 'Imported',
    parent: 'Runbooks',
    spaceKey: 'TEST',
    adf,
    report,
    digest: pageDigest,
  };
  assertEnvelopeReader(readPreview, preview, { digest: 'x' });
  for (const invalid of [
    { adf: { type: 'paragraph' } },
    { adf: { type: 'doc', version: 2, content: [] } },
    { title: ' ' },
    { report: [{ kind: 'other', name: 'x', count: 1 }] },
    { report: [{ kind: 'macro', name: '', count: 1 }] },
    { report: [{ kind: 'macro', name: 'x', count: 0 }] },
    { report: {} },
  ])
    assert.throws(
      () => readPreview({ ok: true, value: { ...preview, ...invalid } }),
      JSON.stringify(invalid),
    );
  const page = { status: 'created', title: 'Imported', url: `${base}/x` };
  assertEnvelopeReader(readCreate, page, { url: 'javascript:alert(1)' });
  assert.deepEqual(readCreate({ ok: true, value: { status: 'uncertain', title: 'Imported' } }), {
    status: 'uncertain',
    title: 'Imported',
  });
  assert.deepEqual(readCreate({ ok: true, value: { ...page, url: null } }), { ...page, url: null });
  assert.throws(() => readCreate({ ok: true, value: { status: 'taken', title: 'Imported' } }));
  assertEnvelopeReader(readReconcile, page, { status: 'pending' });
  for (const status of ['taken', 'absent'])
    assert.deepEqual(readReconcile({ ok: true, value: { status, title: 'Imported' } }), {
      status,
      title: 'Imported',
    });
});

test('every resolver has a UI caller', () => {
  assertResolversCalled(Object.keys(resolvers(confluenceContract())), [
    readFileSync(new URL('../src/app.tsx', import.meta.url), 'utf8'),
  ]);
});

test('a 200 carrying the page under this parent is Created, whatever title Confluence stored', async () => {
  // Measured: Confluence keeps doubled spaces; this covers any normalization it may apply.
  const stored = { ...created, title: 'Imported  again' };
  const sdk = confluenceContract(...checks(), ...conversions(), post('/wiki/api/v2/pages', stored));
  assert.deepEqual(
    await resolvers(sdk).create({
      context,
      payload: { markup, title: 'Imported', digest: pageDigest },
    }),
    {
      ok: true,
      value: {
        status: 'created',
        title: 'Imported  again',
        url: `${base}/spaces/TEST/pages/200/Imported`,
      },
    },
  );
  // A 200 for a page under another parent proves nothing about this import.
  const elsewhere = confluenceContract(
    ...checks(),
    ...conversions(),
    post('/wiki/api/v2/pages', { ...created, parentId: '101' }),
  );
  assert.deepEqual(
    await resolvers(elsewhere).create({
      context,
      payload: { markup, title: 'Imported', digest: pageDigest },
    }),
    { ok: true, value: { status: 'uncertain', title: 'Imported' } },
  );
});

test('reconcile is asked by title only: no browser clock decides whether a page is this import', async () => {
  const old = { ...created, createdAt: '2020-01-01T00:00:00.000Z' };
  const sdk = confluenceContract(get(titleQuery(), { results: [old], _links: { base } }));
  assert.deepEqual(await resolvers(sdk).reconcile({ context, payload: { title: 'Imported' } }), {
    ok: true,
    value: {
      status: 'created',
      title: 'Imported',
      url: `${base}/spaces/TEST/pages/200/Imported`,
    },
  });
});

test('a 400 that names the title says so even when the lookup cannot see the page', async () => {
  // Measured body of a create whose title is taken in the space.
  const body = {
    errors: [
      {
        status: 400,
        code: 'BAD_REQUEST',
        title:
          'A page with this title already exists: A page already exists with the same TITLE in this space',
      },
    ],
  };
  const sdk = confluenceContract(
    ...checks(),
    ...conversions(),
    post('/wiki/api/v2/pages', body, { status: 400 }),
    get(titleQuery(), { results: [], _links: { base } }),
  );
  assert.deepEqual(
    await resolvers(sdk).create({
      context,
      payload: { markup, title: 'Imported', digest: pageDigest },
    }),
    {
      ok: false,
      error:
        'A page titled "Imported" already exists in this space, perhaps archived or restricted. Choose another title.',
    },
  );
});

test("the read after a 400 lets Forge's missing-access error leave the resolver", async () => {
  const consent = Object.assign(new Error('Authentication Required'), {
    name: 'NEEDS_AUTHENTICATION_ERR',
  });
  const sdk = confluenceContract(
    ...checks(),
    ...conversions(),
    post('/wiki/api/v2/pages', {}, { status: 400 }),
    consent,
  );
  await assert.rejects(
    resolvers(sdk).create({ context, payload: { markup, title: 'Imported', digest: pageDigest } }),
    (thrown) => thrown === consent,
  );
});

test('the link after Create stays on the site the parent page was read from', async () => {
  const sdk = confluenceContract(
    ...checks(),
    ...conversions(),
    post('/wiki/api/v2/pages', {
      ...created,
      _links: { base: 'https://evil.example/wiki', webui: '/spaces/TEST/pages/200/x' },
    }),
  );
  const answer = await resolvers(sdk).create({
    context,
    payload: { markup, title: 'Imported', digest: pageDigest },
  });
  assert.deepEqual(answer, {
    ok: true,
    value: { status: 'created', title: 'Imported', url: null },
  });
});

test('every report the resolver returns is one the dialog can read', async () => {
  for (const [name, text] of [
    ['a blank user name', 'See [~ ] for details'],
    ['1,500 different user names', Array.from({ length: 1500 }, (_, i) => `[~u${i}]`).join(' ')],
  ]) {
    const sdk = confluenceContract(
      ...checks(),
      ...conversion('storage', '<p>x</p>'),
      ...conversion('atlas_doc_format', JSON.stringify(adf)),
    );
    const answer = await resolvers(sdk).preview({
      context,
      payload: { markup: text, title: 'Imported' },
    });
    assert.equal(answer.ok, true, name);
    const shown = readPreview(answer).report;
    if (name.startsWith('1,500')) {
      assert.equal(shown.length, 1000, name);
      assert.deepEqual(shown.at(-1), { kind: 'more', name: 'items', count: 501 }, name);
    }
  }
});

test("a personal space's key is accepted as Confluence issues it", async () => {
  for (const key of ['~jsmith', '~557058abc', '~j.smith', '~j-smith_2', '~j@example.com']) {
    const query = new URLSearchParams({ spaceKeyContext: key });
    const sdk = confluenceContract(...checks(), ...conversions(adf, query));
    const answer = await resolvers(sdk).preview({
      context: { ...context, extension: { ...extension, space: { id: '42', key } } },
      payload: { markup, title: 'Imported' },
    });
    assert.equal(answer.ok, true, key);
    sdk.assertDrained();
  }
});

test('a page too deeply nested to compare is refused with a reason, not a crash', async () => {
  // Built as text: JSON.stringify of this depth overflows smaller stacks (CI's runner) itself.
  const depth = 3_000;
  const deep =
    '{"type":"blockquote","content":['.repeat(depth) +
    '{"type":"paragraph","content":[{"type":"text","text":"x"}]}' +
    ']}'.repeat(depth);
  const sdk = confluenceContract(
    ...checks(),
    ...conversion('storage', storage),
    ...conversion('atlas_doc_format', `{"type":"doc","version":1,"content":[${deep}]}`),
  );
  const answer = await resolvers(sdk).preview({ context, payload: { markup, title: 'Imported' } });
  assert.equal(answer.ok, false);
  assert.match(answer.error, /nested too deeply/);
});
