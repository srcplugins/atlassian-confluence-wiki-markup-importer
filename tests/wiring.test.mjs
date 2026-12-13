// src/index.ts as Forge runs it: the real @forge/resolver dispatch and the real @forge/api, over a
// fake Forge runtime (the two globals the SDK reads). Nothing here injects appContext, api or
// route: a wrong wire in index.ts fails.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { licenseStates } from './support/license-states.mjs';

// Forge bundles src/index.ts with webpack, which gives a CommonJS package's `exports.default` to a
// default import; Node gives the whole `module.exports`. This hook does what the bundler does for
// the two real SDK packages, and nothing else.
const interop = (name, named) =>
  `data:text/javascript,${encodeURIComponent(
    `import { createRequire } from 'node:module';
     const m = createRequire(${JSON.stringify(import.meta.url)})(${JSON.stringify(name)});
     export default m.default;
     ${named.map((key) => `export const ${key} = m[${JSON.stringify(key)}];`).join('')}`,
  )}`;
const sdk = {
  '@forge/resolver': interop('@forge/resolver', []),
  '@forge/api': interop('@forge/api', ['route', 'getAppContext']),
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (sdk[specifier] && context.parentURL?.endsWith('/src/index.ts'))
      return { url: sdk[specifier], shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const requests = [];
let answer = () => ({ status: 503, body: {} });
const runtime = (app) => {
  globalThis.__forge_runtime__ = {
    appContext: {
      appId: 'app',
      appVersion: '1.0.0',
      environmentId: 'env',
      invocationId: 'inv',
      installationId: 'inst',
      moduleKey: 'wiki-markup-importer',
      ...structuredClone(app),
    },
    lambdaContext: { getRemainingTimeInMillis: () => 20_000 },
    metrics: {
      counter: () => ({ incr() {} }),
      timing: () => ({ measure: () => ({ stop() {} }) }),
    },
  };
};
globalThis.__forge_fetch__ = async (target, path, init) => {
  requests.push({ target, path, method: init?.method ?? 'GET' });
  const { status, body } = answer(path, init);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null, has: () => false },
    json: async () => structuredClone(body),
    text: async () => JSON.stringify(body),
  };
};
runtime({ environmentType: 'PRODUCTION', license: { active: true } });
const { handler } = await import('../src/index.ts');

const extension = {
  type: 'confluence:contentAction',
  content: { id: '100', type: 'page' },
  space: { id: '42', key: 'TEST' },
};
// As Forge invokes a resolver function: the bridge call, then the backend runtime payload.
const invoke = (functionKey, payload, { accountId = 'server-user', context = {} } = {}) =>
  handler(
    { call: { functionKey, payload }, context: { extension, ...context } },
    { principal: accountId ? { accountId } : undefined },
  );
const payloads = {
  preview: { markup: 'x', title: 'Imported' },
  create: { markup: 'x', title: 'Imported', digest: '0'.repeat(64) },
  reconcile: { title: 'Imported' },
  previewUpdate: { mode: 'append', markup: 'x' },
  update: { mode: 'replace', markup: 'x', digest: '0'.repeat(64), version: '1', warned: 'false' },
  reconcileUpdate: { mode: 'append', version: '1', digest: '0'.repeat(64) },
};
const refusal = /has no active subscription on this site/;

test('the exported handler takes the license from getAppContext() on every invocation', async () => {
  for (const [name, payload] of Object.entries(payloads))
    for (const [state, app, allowed] of licenseStates) {
      requests.length = 0;
      runtime(app);
      const result = await invoke(name, payload);
      assert.equal(result.ok, false, `${name}, ${state}`);
      if (allowed) {
        assert.doesNotMatch(result.error, refusal, `${name}, ${state}`);
        assert.equal(requests.length, 1, `${name}, ${state}`);
      } else {
        assert.match(result.error, refusal, `${name}, ${state}`);
        assert.equal(requests.length, 0, `${name}, ${state}`);
      }
    }
});

test('a license the client sends, in the payload or the bridge context, is not the license', async () => {
  runtime({ environmentType: 'PRODUCTION', license: { active: false } });
  requests.length = 0;
  const result = await handler(
    {
      call: { functionKey: 'preview', payload: payloads.preview },
      context: { extension, license: { active: true }, environmentType: 'DEVELOPMENT' },
    },
    { principal: { accountId: 'server-user' }, license: { isActive: true } },
  );
  assert.match(result.error, refusal);
  assert.equal(requests.length, 0);
});

test('requests go to Confluence as the user Forge authenticated, never as the app', async () => {
  runtime({ environmentType: 'PRODUCTION', license: { active: true } });
  requests.length = 0;
  await invoke('preview', payloads.preview, { context: { accountId: 'client-claimed' } });
  assert.deepEqual(requests, [
    {
      target: { type: 'fpp', provider: 'user', remote: 'confluence', accountId: undefined },
      path: '/wiki/api/v2/pages/100',
      method: 'GET',
    },
  ]);
  // No authenticated user (an anonymous viewer): refused before any request.
  requests.length = 0;
  const anonymous = await invoke('preview', payloads.preview, {
    accountId: null,
    context: { accountId: 'client-claimed' },
  });
  assert.deepEqual(anonymous, { ok: false, error: 'Open this from a Confluence page.' });
  assert.equal(requests.length, 0);
});

test('a full preview through the real SDK route helper sends the seven documented requests', async () => {
  runtime({ environmentType: 'PRODUCTION', license: { active: true } });
  requests.length = 0;
  const base = 'https://example.atlassian.net/wiki';
  const doc = {
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x' }] }],
  };
  answer = (path) => {
    if (path === '/wiki/api/v2/pages/100')
      return {
        status: 200,
        body: { id: '100', title: 'Runbooks', spaceId: '42', status: 'current', _links: { base } },
      };
    if (path.endsWith('/operations'))
      return { status: 200, body: { operations: [{ operation: 'create', targetType: 'page' }] } };
    if (path.startsWith('/wiki/api/v2/pages?'))
      return { status: 200, body: { results: [], _links: { base } } };
    // Each conversion: the async task's start, then its result.
    // A task id as Confluence issues it, colon and all.
    if (path.includes('/convert/async/storage?'))
      return { status: 200, body: { asyncId: '712020:s1_-1_2' } };
    if (path.endsWith('/convert/async/712020:s1_-1_2'))
      return { status: 200, body: { status: 'COMPLETED', value: '<p>x</p>' } };
    if (path.includes('/convert/async/atlas_doc_format?'))
      return { status: 200, body: { asyncId: 'a1' } };
    if (path.endsWith('/convert/async/a1'))
      return { status: 200, body: { status: 'COMPLETED', value: JSON.stringify(doc) } };
    return { status: 404, body: {} };
  };
  const result = await invoke('preview', { markup: 'x', title: 'A & B/C?' });
  answer = () => ({ status: 503, body: {} });
  assert.equal(result.ok, true);
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.path}`),
    [
      'GET /wiki/api/v2/pages/100',
      'GET /wiki/api/v2/spaces/42/operations',
      'GET /wiki/api/v2/pages?space-id=42&title=A+%26+B%2FC%3F&status=current&limit=25',
      'POST /wiki/rest/api/contentbody/convert/async/storage?spaceKeyContext=TEST',
      'GET /wiki/rest/api/contentbody/convert/async/712020:s1_-1_2',
      'POST /wiki/rest/api/contentbody/convert/async/atlas_doc_format?spaceKeyContext=TEST',
      'GET /wiki/rest/api/contentbody/convert/async/a1',
    ],
  );
  assert.ok(
    requests.every((r) => r.target.provider === 'user' && r.target.remote === 'confluence'),
  );
});

test('only the six resolvers exist, and an unexpected failure says nothing internal', async () => {
  runtime({ environmentType: 'PRODUCTION', license: { active: true } });
  await assert.rejects(invoke('delete', {}), /no definition for 'delete'/);
  // getAppContext() failing (no runtime) is not a public message.
  const saved = globalThis.__forge_runtime__;
  globalThis.__forge_runtime__ = undefined;
  requests.length = 0;
  try {
    const result = await invoke('preview', payloads.preview);
    assert.deepEqual(result, {
      ok: false,
      error: 'Request could not be completed. Refresh and check your Confluence access.',
    });
    assert.equal(requests.length, 0);
  } finally {
    globalThis.__forge_runtime__ = saved;
  }
});
