// Sets the fixture space's roles WM-02 needs, on the site under test:
//   WIKI_SPACE_ROLES_PREPARE=1 node tests/hosted/prepare-space-roles.mjs
// In the marked fixture space only, through the space's own role assignments as the
// administrator: the restricted identity holds Viewer, the member Collaborator of their own, and
// the "All licensed users" access class is lowered to Viewer, so the restricted identity may view
// and comment but not add pages while the member still may. Roles add up, so the access class's
// Collaborator, as Confluence creates a space, would otherwise give the restricted identity Add
// pages. No other space and no shared permission scheme is read or changed. It does nothing when
// the identities' permitted operations already match; otherwise it journals the intent, sends
// one write, and reads the result back. A journal left before `applied` stops a rerun until
// inspected.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { request as playwright } from '@playwright/test';
import {
  confluenceCall,
  confluenceTarget,
  findSpace,
  tokenRequest,
} from '@srcplugins/atlassian-forge-test-framework/confluence';

assert.equal(process.env.WIKI_SPACE_ROLES_PREPARE, '1', 'Explicit fixture preparation required');
const app = 'wiki-markup-importer';
const target = confluenceTarget();
// Beside the runs' journals, in the Confluence state's e2e directory, as bste's were.
const journal = `${dirname(target.runs)}/space-${app}-roles.json`;
const save = (data) => {
  mkdirSync(dirname(journal), { recursive: true, mode: 0o700 });
  writeFileSync(journal, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
};
const ok = (status) => status >= 200 && status < 300;

const admin = await tokenRequest();
/** @type {Record<string, import('@playwright/test').APIRequestContext>} */
const sessions = {};
try {
  const call = confluenceCall(admin);
  for (const profile of ['member', 'restricted'])
    sessions[profile] = await playwright.newContext({
      storageState: `${target.authDirectory}/${profile}.json`,
    });
  const calls = {
    member: confluenceCall(sessions.member),
    restricted: confluenceCall(sessions.restricted),
  };
  const space = await findSpace(call, app);
  assert.ok(space, 'Marked fixture space missing: run forge-test prepare');

  /** Each identity's account ID, from its own session. */
  const ids = {};
  for (const [profile, own] of Object.entries(calls)) {
    const { status, body } = await own('/wiki/rest/api/user/current');
    assert.ok(status === 200 && typeof body?.accountId === 'string', `${profile} session invalid`);
    ids[profile] = body.accountId;
  }
  /** The operations Confluence permits an identity in the space. */
  const operations = async (own) => {
    const { status, body } = await own(`/wiki/api/v2/spaces/${space.id}?include-operations=true`);
    assert.equal(status, 200, 'Space read refused');
    return body.operations.results.map((o) => `${o.operation}/${o.targetType}`).sort();
  };
  const settled = async () => {
    const member = await operations(calls.member);
    const restricted = await operations(calls.restricted);
    return {
      member,
      restricted,
      done:
        member.includes('create/page') &&
        restricted.includes('read/space') &&
        !restricted.includes('create/page'),
    };
  };

  const state = existsSync(journal) ? JSON.parse(readFileSync(journal, 'utf8')) : null;
  if (state && state.status !== 'applied')
    throw Error(`Unresolved role change in ${journal}; inspect the space's roles, then mark it`);
  const now = await settled();
  if (now.done) {
    console.log(`${space.key}: roles ready on ${target.host}`);
  } else {
    const roles = await call('/wiki/api/v2/space-roles?limit=50');
    assert.ok(ok(roles.status), 'Space roles read refused');
    const role = (name) => {
      const found = roles.body.results.find((r) => r.name === name && r.type === 'SYSTEM');
      assert.ok(found, `No ${name} role`);
      return found.id;
    };
    const assignments = [
      { principal: { principalType: 'USER', principalId: ids.restricted }, roleId: role('Viewer') },
      {
        principal: { principalType: 'USER', principalId: ids.member },
        roleId: role('Collaborator'),
      },
      {
        principal: { principalType: 'ACCESS_CLASS', principalId: 'all-licensed-users' },
        roleId: role('Viewer'),
      },
    ];
    const entry = {
      space: space.key,
      spaceId: space.id,
      change: 'restricted Viewer; member Collaborator; all-licensed-users Viewer',
      before: now,
      status: 'sending',
      at: new Date().toISOString(),
    };
    save(entry);
    const { status } = await call(
      `/wiki/api/v2/spaces/${space.id}/role-assignments`,
      'POST',
      assignments,
    );
    if ([400, 401, 403, 404].includes(status)) {
      save({ ...entry, status: 'rejected', httpStatus: status });
      throw Error(`Role assignment refused (HTTP ${status})`);
    }
    // Any other answer leaves the journal at `sending` until the read-back settles it.
    let after = await settled();
    for (let i = 0; !after.done && i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      after = await settled();
    }
    assert.ok(
      after.done,
      `Roles not in effect after the write (HTTP ${status}); inspect the space`,
    );
    save({ ...entry, status: 'applied', readBack: after });
    console.log(`${space.key}: roles set on ${target.host}`);
  }
} finally {
  for (const context of Object.values(sessions)) await context.dispose();
  await admin.dispose();
}
