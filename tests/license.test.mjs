import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { confluenceContract } from './support/confluence-contract.mjs';
import { licenseStates } from './support/license-states.mjs';
const { registerResolvers } = await import('../src/resolvers.ts');

const context = {
  accountId: 'synthetic-user',
  extension: { content: { id: '100', type: 'page' }, space: { id: '42', key: 'TEST' } },
};
// What reaches Confluence first for each entry point: the parent read, or the title lookup.
const payloads = {
  preview: { markup: 'x', title: 'Imported' },
  create: { markup: 'x', title: 'Imported', digest: '0'.repeat(64) },
  reconcile: { title: 'Imported' },
  previewUpdate: { mode: 'append', markup: 'x' },
  update: { mode: 'replace', markup: 'x', digest: '0'.repeat(64), version: '1', warned: 'false' },
  reconcileUpdate: { mode: 'append', version: '1', digest: '0'.repeat(64) },
};
const refusal = /has no active subscription on this site\. A site administrator can subscribe/;

test('every entry point runs only for a licensed installation, and checks before it reads', async () => {
  for (const [name, payload] of Object.entries(payloads))
    for (const [state, app, allowed] of licenseStates) {
      // An unreadable answer to the first request: a licensed call got that far.
      const sdk = confluenceContract({ status: 503 });
      const result = await registerResolvers({
        ...sdk,
        appContext: () => structuredClone(app),
      })[name]({ context, payload });
      assert.equal(result.ok, false, `${name}, ${state}`);
      if (allowed) {
        assert.doesNotMatch(result.error, refusal, `${name}, ${state}`);
        assert.equal(sdk.calls.length, 1, `${name}, ${state}`);
      } else {
        assert.match(result.error, refusal, `${name}, ${state}`);
        assert.equal(sdk.calls.length, 0, `${name}, ${state}`);
      }
    }
});
