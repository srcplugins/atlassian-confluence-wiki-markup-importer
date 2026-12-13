// The in-place write, as a table: every answer Confluence or Forge can give to the page update,
// crossed with every outcome of the read-only check that follows an uncertain one; the version
// conflict; unpublished edits; and the checks before the write. Expected results are written here
// from the spec's Writes section, not computed by the code under test. Every row asserts that the
// update was sent exactly once (or never), and that nothing but reads followed it.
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
// The page as published: nodes with Confluence's own attributes, which an append must keep as is.
const existing = {
  type: 'doc',
  version: 1,
  content: [
    {
      type: 'paragraph',
      attrs: { localId: 'p-1' },
      content: [{ type: 'text', text: 'Existing' }],
    },
    {
      type: 'extension',
      attrs: {
        extensionType: 'com.atlassian.confluence.macro.core',
        extensionKey: 'toc',
        parameters: { macroParams: { _parentId: { value: '100' } } },
        localId: 'x-1',
      },
    },
  ],
};
const published = JSON.stringify(existing);
const adf = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }],
};
const appended = { ...existing, content: [...existing.content, ...adf.content] };
const pagePath = '/wiki/api/v2/pages/100';
const editablePath = `${pagePath}?body-format=atlas_doc_format&include-operations=true`;
const draftPath = `${pagePath}?get-draft=true&body-format=atlas_doc_format`;
const page = (more = {}) => ({
  id: '100',
  title: 'Runbooks',
  spaceId: '42',
  status: 'current',
  parentId: '1',
  version: { number: 7, message: '', authorId: 'someone' },
  _links: { base, webui: '/spaces/TEST/pages/100/Runbooks' },
  ...more,
});
const editable = (more = {}) =>
  page({
    body: { atlas_doc_format: { representation: 'atlas_doc_format', value: published } },
    operations: {
      results: [
        { operation: 'read', targetType: 'page' },
        { operation: 'update', targetType: 'page' },
      ],
    },
    ...more,
  });
const draft = (value = published) => ({
  id: '100',
  status: 'draft',
  version: { number: 1 },
  body: { atlas_doc_format: { representation: 'atlas_doc_format', value } },
});
const get = (path, body, more = {}) => ({ expect: { method: 'GET', path }, body, ...more });
const post = (path, body, more = {}) => ({ expect: { method: 'POST', path }, body, ...more });
const conversions = (converted = adf) => [
  post('/wiki/rest/api/contentbody/convert/async/storage?spaceKeyContext=TEST', { asyncId: 's1' }),
  get('/wiki/rest/api/contentbody/convert/async/s1', { status: 'COMPLETED', value: '<p>Body</p>' }),
  post('/wiki/rest/api/contentbody/convert/async/atlas_doc_format?spaceKeyContext=TEST', {
    asyncId: 'a1',
  }),
  get('/wiki/rest/api/contentbody/convert/async/a1', {
    status: 'COMPLETED',
    value: JSON.stringify(converted),
  }),
];
/** Everything the update reads before it writes, with a preview that showed no warning. */
const before = () => [get(editablePath, editable()), ...conversions(), get(draftPath, draft())];
const resolvers = (sdk) =>
  registerResolvers({ ...sdk, appContext: () => ({ environmentType: 'DEVELOPMENT' }) });
const payload = (mode = 'append', more = {}) => ({
  mode,
  markup: 'Body',
  digest: digest(mode === 'append' ? appended : adf),
  version: '7',
  warned: 'false',
  ...more,
});
const puts = (sdk) => sdk.calls.filter((call) => call.method === 'PUT');
const writes = (sdk) =>
  sdk.calls.filter((call) => (call.method ?? 'GET') !== 'GET' && !call.path.includes('/convert/'));

const cantEdit = "You don't have permission to edit this page.";
const changed = 'The page changed since your preview. Preview again.';
const startedEditing = 'Someone has started editing this page since your preview. Preview again.';
const refused = (status) => `Confluence refused the change (HTTP ${status}). Nothing was changed.`;
const uncertain = { ok: true, value: { status: 'uncertain', mode: 'append', version: 7 } };
const updated = { ok: true, value: { status: 'updated', mode: 'append', title: 'Runbooks' } };
const answered = page({ version: { number: 8, message: 'x', authorId: user } });
const transport = () => Error('socket hang up');

// [name, the answer to the update, what the resolver must say]
const answers = [
  ['200 with the page at the next version', { status: 200, body: answered }, updated],
  ['201 with the page', { status: 201, body: answered }, updated],
  ['400', { status: 400, body: {} }, { ok: false, error: refused(400) }],
  ['401', { status: 401, body: {} }, { ok: false, error: cantEdit }],
  ['403', { status: 403, body: {} }, { ok: false, error: cantEdit }],
  // Measured: a user the page's restrictions let view but not edit.
  ['404', { status: 404, body: {} }, { ok: false, error: cantEdit }],
  [
    '413',
    { status: 413, body: {} },
    {
      ok: false,
      error: 'The updated page is too large for Confluence. Nothing was changed.',
    },
  ],
  [
    '429',
    { status: 429, body: {} },
    { ok: false, error: 'Confluence is busy (HTTP 429). Try again later. Nothing was changed.' },
  ],
  [
    '429 with Retry-After',
    { status: 429, body: {}, headers: { 'Retry-After': '120' } },
    {
      ok: false,
      error: 'Confluence is busy (HTTP 429). Try again in 2 minutes. Nothing was changed.',
    },
  ],
  ['408', { status: 408, body: {} }, uncertain],
  ['500', { status: 500, body: {} }, uncertain],
  ['502', { status: 502, body: {} }, uncertain],
  ['503', { status: 503, body: {} }, uncertain],
  ['504', { status: 504, body: {} }, uncertain],
  ['200, unreadable body', { status: 200, invalidJson: true }, uncertain],
  ['200, empty object', { status: 200, body: {} }, uncertain],
  ['200, an array', { status: 200, body: [answered] }, uncertain],
  ['200, null', { status: 200, body: null }, uncertain],
  ['200, another page', { status: 200, body: { ...answered, id: '101' } }, uncertain],
  // Measured 2026-12-02: an administrator's PUT on a page trashed since the read restores it and
  // answers 200 at the version read, without the new body; never reported as added.
  ['200, the version read', { status: 200, body: page() }, uncertain],
  ['200, a later version', { status: 200, body: page({ version: { number: 9 } }) }, uncertain],
  ['200, no version', { status: 200, body: page({ version: undefined }) }, uncertain],
  ['204, no body', { status: 204, invalidJson: true }, uncertain],
  ['transport error', transport(), uncertain],
];

test('every answer to the update: what the user is told, one PUT, nothing sent after it', async () => {
  for (const [name, answer, expected] of answers) {
    const sdk = confluenceContract(...before(), answer);
    const result = await resolvers(sdk).update({ context, payload: payload() });
    assert.deepEqual(result, expected, name);
    assert.equal(puts(sdk).length, 1, `${name}: one update`);
    assert.equal(writes(sdk).length, 1, `${name}: no other write`);
    assert.equal(sdk.calls.length, 7, `${name}: nothing sent after the answer`);
    sdk.assertDrained();
  }
});

test('append sends the published body untouched with the converted nodes after it, as the next version', async () => {
  const sdk = confluenceContract(...before(), { status: 200, body: answered });
  await resolvers(sdk).update({ context, payload: payload() });
  const [sent] = puts(sdk);
  assert.equal(sdk.calls.at(-1), sent);
  assert.equal(sent.actor, 'asUser');
  assert.equal(sent.path, pagePath);
  const body = JSON.parse(sent.body);
  assert.deepEqual(body, {
    id: '100',
    status: 'current',
    title: 'Runbooks',
    body: { representation: 'atlas_doc_format', value: body.body.value },
    version: {
      number: 8,
      message: `Wiki Markup Importer: added wiki markup at the end (import ${digest(appended).slice(0, 8)})`,
    },
  });
  // Byte for byte: the published nodes (their localId and _parentId too), then the new ones.
  assert.equal(
    body.body.value,
    JSON.stringify({ ...existing, content: [...existing.content, ...adf.content] }),
  );
});

test('replace sends the converted page alone, with its own version message', async () => {
  const sdk = confluenceContract(...before(), {
    status: 200,
    body: answered,
  });
  const result = await resolvers(sdk).update({ context, payload: payload('replace') });
  assert.deepEqual(result, {
    ok: true,
    value: { status: 'updated', mode: 'replace', title: 'Runbooks' },
  });
  const body = JSON.parse(puts(sdk)[0].body);
  assert.equal(body.body.value, JSON.stringify(adf));
  assert.deepEqual(body.version, {
    number: 8,
    message: `Wiki Markup Importer: replaced the content with wiki markup (import ${digest(adf).slice(0, 8)})`,
  });
});

test('a page at another version than previewed is refused before any conversion or write', async () => {
  // Behind the preview (a version deleted): nothing to look up.
  const behind = confluenceContract(get(editablePath, editable({ version: { number: 6 } })));
  assert.deepEqual(await resolvers(behind).update({ context, payload: payload() }), {
    ok: false,
    error: changed,
  });
  assert.equal(behind.calls.length, 1);
  behind.assertDrained();
  // Past it: version + 1 is someone else's write (or this user's other one), so changed.
  for (const number of [8, 9])
    for (const [name, next] of [
      ['someone else', { number: 8, authorId: 'other', message: '' }],
      ['this user, another edit', { number: 8, authorId: user, message: 'edited' }],
      ['this user, no comment', { number: 8, authorId: user }],
    ]) {
      const sdk = confluenceContract(
        get(editablePath, editable({ version: { number } })),
        get(`${pagePath}/versions/8`, next),
      );
      const result = await resolvers(sdk).update({ context, payload: payload() });
      assert.deepEqual(result, { ok: false, error: changed }, `version ${number}, ${name}`);
      assert.equal(sdk.calls.length, 2, `version ${number}, ${name}: no conversion`);
      sdk.assertDrained();
    }
  // The same version with another body (an append previewed on other content) is stale.
  const other = JSON.stringify({ ...existing, content: [existing.content[0]] });
  const sdk = confluenceContract(
    get(
      editablePath,
      editable({
        body: { atlas_doc_format: { representation: 'atlas_doc_format', value: other } },
      }),
    ),
    ...conversions(),
  );
  const result = await resolvers(sdk).update({ context, payload: payload() });
  assert.deepEqual(result, { ok: false, error: 'The preview is out of date. Preview again.' });
  assert.equal(writes(sdk).length, 0);
  sdk.assertDrained();
});

// The draft as Confluence answers it: the published body, the same with its save-time attributes
// (measured on a page written through REST and never opened), and with text nobody published.
const saveTime = JSON.stringify({
  ...existing,
  content: [
    {
      ...existing.content[0],
      content: [
        { type: 'text', text: 'Exist' },
        { type: 'text', text: 'ing' },
      ],
    },
    { ...existing.content[1], attrs: { ...existing.content[1].attrs, layout: 'default' } },
  ],
});
const typed = JSON.stringify({
  ...existing,
  content: [...existing.content, { type: 'paragraph', content: [{ type: 'text', text: 'WIP' }] }],
});

test('the preview says whether the page has unpublished edits, ignoring save-time attributes', async () => {
  for (const [name, value, unpublished] of [
    ['the published body', published, false],
    ["Confluence's save-time attributes", saveTime, false],
    ['text nobody published', typed, true],
    ['not a document', '{}', true],
  ]) {
    const sdk = confluenceContract(
      get(editablePath, editable()),
      ...conversions(),
      get(draftPath, draft(value)),
    );
    const result = await resolvers(sdk).previewUpdate({
      context,
      payload: { mode: 'append', markup: 'Body' },
    });
    assert.equal(result.ok, true, name);
    assert.equal(result.value.unpublished, unpublished, name);
    assert.deepEqual(result.value.adf, adf, `${name}: the converted part only`);
    assert.equal(result.value.digest, digest(appended), `${name}: the whole new body's digest`);
    assert.equal(result.value.version, 7, name);
    assert.equal(result.value.title, 'Runbooks', name);
    assert.equal(writes(sdk).length, 0, name);
    sdk.assertDrained();
  }
  for (const [name, failure] of [
    ['refused', { status: 403, body: {} }],
    ['another page', { status: 200, body: { ...draft(), id: '101' } }],
    ['no body', { status: 200, body: { id: '100' } }],
    ['transport error', transport()],
  ]) {
    const sdk = confluenceContract(get(editablePath, editable()), ...conversions(), failure);
    const result = await resolvers(sdk).previewUpdate({
      context,
      payload: { mode: 'replace', markup: 'Body' },
    });
    assert.equal(result.ok, false, `draft ${name}: the preview fails`);
    sdk.assertDrained();
  }
});

// Measured 2026-12-07 (wiki-markup-importer#kcyp): a page nobody has opened in the editor since it
// was made with its space (a space's home page) has no draft, and the draft read answers 404
// "Draft for page with id [N] not found", where the page read just before answered 200.
const noDraft = {
  status: 404,
  body: { errors: [{ status: 404, title: 'Draft for page with id [100] not found' }] },
};

test('a page with no draft, such as a space home page never opened in the editor, has no unpublished edits', async () => {
  const overview = {
    ...context,
    extension: { ...context.extension, content: { id: '100', type: 'space' } },
  };
  for (const [name, at] of [
    ['from the space overview', overview],
    ['from the page', context],
  ]) {
    const sdk = confluenceContract(
      get(editablePath, editable()),
      ...conversions(),
      get(draftPath, null, noDraft),
    );
    const result = await resolvers(sdk).previewUpdate({
      context: at,
      payload: { mode: 'append', markup: 'Body' },
    });
    assert.equal(result.ok, true, `${name}: ${result.error}`);
    assert.equal(result.value.unpublished, false, name);
    assert.deepEqual(result.value.adf, adf, name);
    assert.equal(result.value.digest, digest(appended), name);
    assert.equal(writes(sdk).length, 0, name);
    sdk.assertDrained();

    // The unwarned write reads the draft again, finds none, and writes once.
    const write = confluenceContract(
      get(editablePath, editable()),
      ...conversions(),
      get(draftPath, null, noDraft),
      { status: 200, body: answered },
    );
    assert.deepEqual(await resolvers(write).update({ context: at, payload: payload() }), updated);
    assert.equal(puts(write).length, 1, name);
    write.assertDrained();
  }
});

test('unpublished edits after an unwarned preview refuse the write; a warned preview writes without rereading', async () => {
  const unwarned = confluenceContract(
    get(editablePath, editable()),
    ...conversions(),
    get(draftPath, draft(typed)),
  );
  assert.deepEqual(await resolvers(unwarned).update({ context, payload: payload() }), {
    ok: false,
    error: startedEditing,
  });
  assert.equal(writes(unwarned).length, 0);
  unwarned.assertDrained();

  const saveOnly = confluenceContract(
    get(editablePath, editable()),
    ...conversions(),
    get(draftPath, draft(saveTime)),
    { status: 200, body: answered },
  );
  assert.deepEqual(await resolvers(saveOnly).update({ context, payload: payload() }), updated);
  saveOnly.assertDrained();

  const warned = confluenceContract(get(editablePath, editable()), ...conversions(), {
    status: 200,
    body: answered,
  });
  const result = await resolvers(warned).update({
    context,
    payload: payload('append', { warned: 'true' }),
  });
  assert.deepEqual(result, updated);
  assert.equal(warned.calls.filter((call) => call.path === draftPath).length, 0);
  warned.assertDrained();
});

test('a user who may not edit the page, or a page that is no longer one to edit, is refused before conversion', async () => {
  for (const [name, body, error] of [
    [
      'view only (measured: no update operation)',
      editable({ operations: { results: [{ operation: 'read', targetType: 'page' }] } }),
      cantEdit,
    ],
    [
      'update on another target',
      editable({ operations: { results: [{ operation: 'update', targetType: 'space' }] } }),
      cantEdit,
    ],
    ['another space', editable({ spaceId: '43' }), cantEdit],
    ['archived', editable({ status: 'archived' }), cantEdit],
    ['a live doc', editable({ subtype: 'live' }), 'Wiki markup import works from pages.'],
  ])
    for (const run of [
      (api) => api.previewUpdate({ context, payload: { mode: 'append', markup: 'Body' } }),
      (api) => api.update({ context, payload: payload('replace') }),
    ]) {
      const sdk = confluenceContract(get(editablePath, body));
      assert.deepEqual(await run(resolvers(sdk)), { ok: false, error }, name);
      assert.equal(sdk.calls.length, 1, name);
      sdk.assertDrained();
    }
  for (const [name, body] of [
    ['no operations', editable({ operations: undefined })],
    ['operations not a list', editable({ operations: { results: 'update' } })],
    ['no body', editable({ body: undefined })],
    ['no version', editable({ version: undefined })],
    ['another page', editable({ id: '101' })],
  ]) {
    const sdk = confluenceContract(get(editablePath, body));
    const result = await resolvers(sdk).update({ context, payload: payload() });
    assert.deepEqual(result, { ok: false, error: 'Confluence returned unreadable data.' }, name);
    sdk.assertDrained();
  }
});

test('append checks the size of the whole new page, never truncating', async () => {
  const big = JSON.stringify({
    ...existing,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'a'.repeat(4.5 * 1024 * 1024) }] },
    ],
  });
  const large = editable({
    body: { atlas_doc_format: { representation: 'atlas_doc_format', value: big } },
  });
  const sdk = confluenceContract(get(editablePath, large), ...conversions());
  const result = await resolvers(sdk).previewUpdate({
    context,
    payload: { mode: 'append', markup: 'Body' },
  });
  assert.equal(result.ok, false);
  assert.match(
    result.error,
    /^The page with the markup added is too large \(4\.5 MB; the limit is 4\.5 MB\)\./,
  );
  sdk.assertDrained();
  // Replacing it is the converted page alone, which fits.
  const replace = confluenceContract(
    get(editablePath, large),
    ...conversions(),
    get(draftPath, draft(big)),
  );
  const replaced = await resolvers(replace).previewUpdate({
    context,
    payload: { mode: 'replace', markup: 'Body' },
  });
  assert.equal(replaced.ok, true);
  assert.equal(replaced.value.digest, digest(adf));
});

// The check after an uncertain update: version + 1 from the history, and the page's version.
const versionPath = `${pagePath}/versions/8`;
// The message names the mode and the start of the new body's digest, as the spec says.
const appendMessage = `Wiki Markup Importer: added wiki markup at the end (import ${digest(appended).slice(0, 8)})`;
const checkPayload = { mode: 'append', version: '7', digest: digest(appended) };
const reconciled = [
  [
    'this import, at version + 1',
    { number: 8, authorId: user, message: appendMessage },
    8,
    'updated',
  ],
  [
    'someone else at version + 1',
    { number: 8, authorId: 'other', message: appendMessage },
    8,
    'changed',
  ],
  ['this user, another message', { number: 8, authorId: user, message: 'edited' }, 8, 'changed'],
  [
    'this user, the replace message',
    {
      number: 8,
      authorId: user,
      message: `Wiki Markup Importer: replaced the content with wiki markup (import ${digest(appended).slice(0, 8)})`,
    },
    8,
    'changed',
  ],
  [
    'this user, the append message of another body (another dialog)',
    {
      number: 8,
      authorId: user,
      message: `Wiki Markup Importer: added wiki markup at the end (import ${digest(adf).slice(0, 8)})`,
    },
    8,
    'changed',
  ],
  [
    'this user, the message without the import',
    { number: 8, authorId: user, message: 'Wiki Markup Importer: added wiki markup at the end' },
    8,
    'changed',
  ],
  ['no version + 1, the page as previewed', null, 7, 'unchanged'],
  ['no version + 1, a version deleted since', null, 6, 'changed'],
  ['no version + 1, the page further on', null, 9, 'changed'],
];
const unknown = [
  ['page read refused', [{ status: 403, body: {} }]],
  ['page with no version', [get(pagePath, page({ version: undefined }))]],
  ['version read unavailable', [get(pagePath, page()), { status: 503, body: {} }]],
  ['version unreadable', [get(pagePath, page()), { status: 200, invalidJson: true }]],
  [
    'version of another number',
    [
      get(pagePath, page()),
      get(versionPath, { number: 9, authorId: user, message: appendMessage }),
    ],
  ],
  [
    'version with no author',
    [get(pagePath, page()), get(versionPath, { number: 8, message: appendMessage })],
  ],
  ['transport error', [get(pagePath, page()), transport()]],
];

test('every uncertain update, then every check outcome: one PUT in total, the rest reads', async () => {
  const uncertainAnswers = answers.filter(([, , expected]) => expected === uncertain);
  assert.equal(uncertainAnswers.length, 15);
  for (const [name, answer] of uncertainAnswers) {
    for (const [found, version, current, status] of reconciled) {
      const sdk = confluenceContract(
        ...before(),
        answer,
        get(pagePath, page({ version: { number: current } })),
        version
          ? get(versionPath, version)
          : { expect: { method: 'GET', path: versionPath }, status: 404, body: {} },
      );
      const api = resolvers(sdk);
      assert.deepEqual(await api.update({ context, payload: payload() }), uncertain, name);
      const result = await api.reconcileUpdate({
        context,
        payload: checkPayload,
      });
      assert.deepEqual(
        result,
        { ok: true, value: { status, title: 'Runbooks' } },
        `${name}, then ${found}`,
      );
      assert.equal(puts(sdk).length, 1, `${name}, then ${found}`);
      assert.equal(writes(sdk).length, 1, `${name}, then ${found}`);
      sdk.assertDrained();
    }
    for (const [found, responses] of unknown) {
      const sdk = confluenceContract(...before(), answer, ...responses);
      const api = resolvers(sdk);
      await api.update({ context, payload: payload() });
      const result = await api.reconcileUpdate({
        context,
        payload: checkPayload,
      });
      assert.equal(result.ok, false, `${name}, then ${found}`);
      assert.equal(puts(sdk).length, 1, `${name}, then ${found}`);
      assert.equal(sdk.calls.length, 7 + responses.length, `${name}, then ${found}: no retry`);
      sdk.assertDrained();
    }
  }
});

test('payloads other than exactly the in-place fields are refused before any request', async () => {
  for (const [name, run] of Object.entries({
    'update without warned': (api) =>
      api.update({ context, payload: { ...payload(), warned: undefined } }),
    'update with warned not a flag': (api) =>
      api.update({ context, payload: payload('append', { warned: 'yes' }) }),
    'update at version 0': (api) =>
      api.update({ context, payload: payload('append', { version: '0' }) }),
    'update at a version not a number': (api) =>
      api.update({ context, payload: payload('append', { version: '7a' }) }),
    'update as a new page': (api) => api.update({ context, payload: payload('new') }),
    'update with a target': (api) =>
      api.update({ context, payload: { ...payload(), pageId: '100' } }),
    'update with blank markup': (api) =>
      api.update({ context, payload: payload('append', { markup: ' ' }) }),
    'update with an upper-case digest': (api) =>
      api.update({
        context,
        payload: payload('append', { digest: payload().digest.toUpperCase() }),
      }),
    'preview with a title': (api) =>
      api.previewUpdate({ context, payload: { mode: 'append', markup: 'Body', title: 'T' } }),
    'preview with no mode': (api) => api.previewUpdate({ context, payload: { markup: 'Body' } }),
    'reconcile at version -1': (api) =>
      api.reconcileUpdate({ context, payload: { ...checkPayload, version: '-1' } }),
    'reconcile with no mode': (api) =>
      api.reconcileUpdate({ context, payload: { version: '7', digest: checkPayload.digest } }),
    'reconcile with no digest': (api) =>
      api.reconcileUpdate({ context, payload: { mode: 'append', version: '7' } }),
    'reconcile with extra fields': (api) =>
      api.reconcileUpdate({ context, payload: { ...checkPayload, markup: 'Body' } }),
  })) {
    const sdk = confluenceContract();
    assert.equal((await run(resolvers(sdk))).ok, false, name);
    assert.equal(sdk.calls.length, 0, name);
  }
});

test('a stale update whose next version is this import (an earlier press that landed) answers updated without a second write', async () => {
  for (const number of [8, 9]) {
    const sdk = confluenceContract(
      get(editablePath, editable({ version: { number } })),
      get(versionPath, { number: 8, authorId: user, message: appendMessage }),
    );
    const result = await resolvers(sdk).update({ context, payload: payload() });
    assert.deepEqual(result, updated, `page at version ${number}`);
    assert.equal(puts(sdk).length, 0, `page at version ${number}: no PUT`);
    assert.equal(sdk.calls.length, 2, `page at version ${number}: no conversion`);
    sdk.assertDrained();
  }
  // The history unreadable: no write, and no claim either way.
  const sdk = confluenceContract(
    get(editablePath, editable({ version: { number: 8 } })),
    get(versionPath, {}, { status: 503 }),
  );
  const result = await resolvers(sdk).update({ context, payload: payload() });
  assert.equal(result.ok, false);
  assert.notEqual(result.error, changed);
  assert.equal(puts(sdk).length, 0);
  sdk.assertDrained();
});

test('a 409 on the update says the page changed only when a read shows it moved on', async () => {
  for (const [name, after, error] of [
    // Atlassian documents 409 for a space that needs approval before publishing.
    ['still at the version read', [get(pagePath, page())], refused(409)],
    [
      'past the version read',
      [
        get(pagePath, page({ version: { number: 8, authorId: 'other' } })),
        get(versionPath, { number: 8, authorId: 'other', message: '' }),
      ],
      changed,
    ],
    [
      'the read fails',
      [{ expect: { method: 'GET', path: pagePath }, status: 503, body: {} }],
      refused(409),
    ],
    [
      'the read refused',
      [{ expect: { method: 'GET', path: pagePath }, status: 404, body: {} }],
      refused(409),
    ],
  ]) {
    const sdk = confluenceContract(...before(), { status: 409, body: {} }, ...after);
    const result = await resolvers(sdk).update({ context, payload: payload() });
    assert.deepEqual(result, { ok: false, error }, name);
    assert.equal(puts(sdk).length, 1, `${name}: one PUT`);
    assert.equal(writes(sdk).length, 1, `${name}: nothing else written`);
    sdk.assertDrained();
  }
  // Moved on by this very import, from another dialog that previewed the same: it is in the page.
  const sdk = confluenceContract(
    ...before(),
    { status: 409, body: {} },
    get(pagePath, page({ version: { number: 8, authorId: user } })),
    get(versionPath, { number: 8, authorId: user, message: appendMessage }),
  );
  assert.deepEqual(await resolvers(sdk).update({ context, payload: payload() }), updated);
  assert.equal(puts(sdk).length, 1);
  sdk.assertDrained();
});

test('a draft that differs only inside a key named __proto__ is still unpublished edits', async () => {
  const withParameter = (value) =>
    JSON.stringify({
      ...existing,
      content: [
        existing.content[0],
        {
          ...existing.content[1],
          attrs: {
            ...existing.content[1].attrs,
            parameters: { macroParams: JSON.parse(`{"__proto__":{"value":"${value}"}}`) },
          },
        },
      ],
    });
  const publishedBody = withParameter('published');
  const sdk = confluenceContract(
    get(
      editablePath,
      editable({
        body: { atlas_doc_format: { representation: 'atlas_doc_format', value: publishedBody } },
      }),
    ),
    ...conversions(),
    get(draftPath, draft(withParameter('typed'))),
  );
  const result = await resolvers(sdk).previewUpdate({
    context,
    payload: { mode: 'replace', markup: 'Body' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.unpublished, true);
  sdk.assertDrained();
});

test('from the space overview, replace is refused before any request; append works', async () => {
  const overview = {
    ...context,
    extension: { ...context.extension, content: { id: '100', type: 'space' } },
  };
  for (const run of [
    (api) => api.previewUpdate({ context: overview, payload: { mode: 'replace', markup: 'Body' } }),
    (api) => api.update({ context: overview, payload: payload('replace') }),
  ]) {
    const sdk = confluenceContract();
    assert.deepEqual(await run(resolvers(sdk)), {
      ok: false,
      error: "Replacing a page's content isn't available from the space overview.",
    });
    assert.equal(sdk.calls.length, 0);
  }
  const sdk = confluenceContract(...before(), { status: 200, body: answered });
  assert.deepEqual(await resolvers(sdk).update({ context: overview, payload: payload() }), updated);
  sdk.assertDrained();
});

test('throttling on the update, a conversion or the history read is logged as confluence_throttled', async () => {
  const logged = [];
  const original = console.error;
  console.error = (line) => logged.push(line);
  try {
    const throttled = { status: 429, body: {} };
    const put = confluenceContract(...before(), throttled);
    await resolvers(put).update({ context, payload: payload() });
    const conversion = confluenceContract(get(editablePath, editable()), {
      expect: { method: 'POST' },
      ...throttled,
    });
    await resolvers(conversion).previewUpdate({
      context,
      payload: { mode: 'append', markup: 'Body' },
    });
    const history = confluenceContract(get(pagePath, page()), {
      expect: { method: 'GET', path: versionPath },
      ...throttled,
    });
    assert.deepEqual(await resolvers(history).reconcileUpdate({ context, payload: checkPayload }), {
      ok: false,
      error: 'Confluence is busy (HTTP 429). Try again later.',
    });
  } finally {
    console.error = original;
  }
  assert.deepEqual(
    logged.filter((line) => line.includes('confluence_throttled')),
    Array(3).fill(JSON.stringify({ event: 'confluence_throttled' })),
  );
});
