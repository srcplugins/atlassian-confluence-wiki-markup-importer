// The size limits at their exact edges, in bytes as the spec states them: 400 KB of UTF-8 markup,
// 255 characters of title, 4.5 MB of converted page as it goes in the create request (a JSON
// string inside JSON). The existing tests step over the edges (409,599 and 409,602 bytes).
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { confluenceContract } from './support/confluence-contract.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');

const KB = 1024;
const context = {
  accountId: 'synthetic-user',
  extension: {
    type: 'confluence:contentAction',
    content: { id: '100', type: 'page' },
    space: { id: '42', key: 'TEST' },
  },
};
const base = 'https://example.atlassian.net/wiki';
const resolvers = (sdk) =>
  registerResolvers({ ...sdk, appContext: () => ({ environmentType: 'DEVELOPMENT' }) });
const tooLarge = {
  ok: false,
  error: 'The markup is larger than 400 KB. Split it into several pages.',
};
const bytes = (value) => Buffer.byteLength(value, 'utf8');

test('400 KB of markup is accepted to the byte and one byte more is refused before any request', async () => {
  for (const [name, unit] of [
    ['ASCII', 'a'],
    ['two-byte', 'é'],
    ['three-byte', '日'],
    ['four-byte', '😀'],
    ['quotes', '"'],
    ['backslashes', '\\'],
    ['line breaks', '\n|'],
  ]) {
    const fits = unit.repeat(Math.floor((400 * KB) / bytes(unit)));
    assert.ok(bytes(fits) <= 400 * KB && bytes(fits) > 400 * KB - 4, name);
    const pad = 'x'.repeat(400 * KB - bytes(fits));
    for (const run of ['preview', 'create']) {
      const more = run === 'create' ? { digest: '0'.repeat(64) } : {};
      const within = confluenceContract({ status: 503 });
      const accepted = await resolvers(within)[run]({
        context,
        payload: { markup: fits + pad, title: 'T', ...more },
      });
      assert.equal(within.calls.length, 1, `${name}, ${run}: exactly 400 KB reaches Confluence`);
      assert.notDeepEqual(accepted, tooLarge);
      const over = confluenceContract();
      assert.deepEqual(
        await resolvers(over)[run]({
          context,
          payload: { markup: `${fits}${pad}x`, title: 'T', ...more },
        }),
        tooLarge,
        `${name}, ${run}`,
      );
      assert.equal(over.calls.length, 0, `${name}, ${run}`);
    }
  }
});

test('a title of 255 characters is accepted and 256 refused, counted after trimming', async () => {
  for (const [title, allowed] of [
    ['T'.repeat(255), true],
    [` ${'T'.repeat(255)} `, true],
    ['T'.repeat(256), false],
    ['é'.repeat(255), true],
  ])
    for (const [run, payload] of Object.entries({
      preview: { markup: 'x', title },
      create: { markup: 'x', title, digest: '0'.repeat(64) },
      reconcile: { title },
    })) {
      const sdk = confluenceContract({ status: 503 });
      const result = await resolvers(sdk)[run]({ context, payload });
      assert.equal(sdk.calls.length, allowed ? 1 : 0, `${run}, ${title.length}`);
      if (!allowed)
        assert.deepEqual(result, { ok: false, error: 'The title is longer than 255 characters.' });
    }
});

test('the converted page is measured as it goes in the create request, and refused over 4.5 MB', async () => {
  const limit = 4.5 * KB * KB;
  const doc = (textValue) => ({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text: textValue }] }],
  });
  // The size of the `value` string inside the request body, quotes and escapes included.
  const inRequest = (adf) =>
    bytes(JSON.stringify({ value: JSON.stringify(adf) })) - bytes('{"value":}');
  const queue = (adf) => [
    { body: { id: '100', title: 'Runbooks', spaceId: '42', status: 'current', _links: { base } } },
    { body: { operations: [{ operation: 'create', targetType: 'page' }] } },
    { body: { results: [], _links: { base } } },
    // Each conversion: the async task's start, then its result.
    { body: { asyncId: 's1' } },
    { body: { status: 'COMPLETED', value: '<p>x</p>' } },
    { body: { asyncId: 'a1' } },
    { body: { status: 'COMPLETED', value: JSON.stringify(adf) } },
  ];
  const preview = async (adf) => {
    const sdk = confluenceContract(...queue(adf));
    return resolvers(sdk).preview({ context, payload: { markup: 'x', title: 'T' } });
  };
  const overhead = inRequest(doc(''));
  const exact = doc('a'.repeat(limit - overhead));
  assert.equal(inRequest(exact), limit);
  assert.equal((await preview(exact)).ok, true, 'exactly 4.5 MB');
  const over = await preview(doc('a'.repeat(limit - overhead + 1)));
  assert.deepEqual(over, {
    ok: false,
    error:
      'The converted page is too large (4.5 MB; the limit is 4.5 MB). Split the markup into several pages.',
  });
  // 1.2 million quotes: 2.4 MB as JSON, 4.8 MB as a JSON string inside JSON.
  const quotes = doc('"'.repeat(1_200_000));
  assert.ok(bytes(JSON.stringify(quotes)) < limit && inRequest(quotes) > limit);
  const refused = await preview(quotes);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /^The converted page is too large \(4\.6 MB; the limit is 4\.5 MB\)/);
});
