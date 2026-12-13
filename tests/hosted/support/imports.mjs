// A journaled import run for Wiki Markup Importer's journeys: marked pages and blog posts in this
// app's fixture space (and marked pages in the administrator's personal space), and the pages the
// app creates under them. Every page the run creates, or expects the app to create, is in the
// run's FixtureRun journal before the request that makes it, under a title that starts with the
// run marker; cleanup rechecks each one's marker and space before it purges it. Writes are sent
// once and never repeated; an uncertain answer is settled by a read.
import { randomUUID } from 'node:crypto';
import { FixtureRun, isRunMarker, markers } from '@srcplugins/atlassian-forge-test-framework/core';
import {
  confluenceTarget,
  findSpace,
  journalFile,
  pageAdapter,
  personalSpace,
  restrictPage,
} from '@srcplugins/atlassian-forge-test-framework/confluence';

const app = 'wiki-markup-importer';
const ok = (status) => status >= 200 && status < 300;
const isId = (value) => /^[1-9]\d*$/.test(String(value ?? ''));

async function accountId(call) {
  const { status, body } = await call('/wiki/rest/api/user/current');
  if (status !== 200 || typeof body?.accountId !== 'string' || body.type !== 'known')
    throw Error('Signed-in account unavailable.');
  return body.accountId;
}

/** FixtureRun adapter for disposable blog posts in the fixture space, as `pageAdapter` for pages. */
function blogAdapter(call, space, runId) {
  const owned = (expected) =>
    isRunMarker(expected?.marker, runId) && expected.title?.startsWith(`${expected.marker} `);
  const read = async (id) => {
    const { status, body } = await call(
      `/wiki/api/v2/blogposts/${id}?status=current&status=trashed&status=draft`,
    );
    if (status === 404) return null;
    if (!ok(status)) throw Error(`Blog post read refused (HTTP ${status}).`);
    return body;
  };
  const find = async (expected) => {
    if (!owned(expected)) throw Error('Unmarked blog post fixture.');
    const { status, body } = await call(
      `/wiki/api/v2/spaces/${space.id}/blogposts?title=${encodeURIComponent(expected.title)}` +
        '&status=current&status=trashed&limit=5',
    );
    if (!ok(status)) throw Error(`Blog post search refused (HTTP ${status}).`);
    return (body?.results ?? []).filter((post) => post.title === expected.title);
  };
  return {
    async create(expected) {
      if (!owned(expected)) throw Error('Unmarked blog post fixture.');
      const { status, body } = await call('/wiki/api/v2/blogposts', 'POST', {
        spaceId: space.id,
        status: 'current',
        title: expected.title,
        body: { representation: 'storage', value: '<p>Synthetic data only.</p>' },
      });
      if (!ok(status)) throw Error(`Blog post create refused (HTTP ${status}).`);
      return { id: body?.id };
    },
    find,
    absent: async (expected) => (await find(expected)).length === 0,
    read,
    async verify(entry, current) {
      let post = current ?? (await read(entry.id));
      for (let i = 0; !post && current === undefined && i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        post = await read(entry.id);
      }
      if (
        !owned(entry.expected) ||
        post?.title !== entry.expected.title ||
        String(post.spaceId) !== space.id
      )
        throw Error('Blog post ownership mismatch');
    },
    async remove(entry) {
      const post = await read(entry.id);
      if (post?.status !== 'trashed') {
        const trashed = await call(`/wiki/api/v2/blogposts/${entry.id}`, 'DELETE');
        if (!ok(trashed.status)) throw Error(`Blog post delete refused (HTTP ${trashed.status}).`);
      }
      const purged = await call(`/wiki/api/v2/blogposts/${entry.id}?purge=true`, 'DELETE');
      if (!ok(purged.status)) throw Error(`Blog post purge refused (HTTP ${purged.status}).`);
      for (let i = 0; i < 4 && (await read(entry.id)) !== null; i++)
        await new Promise((resolve) => setTimeout(resolve, 2000));
    },
  };
}

/**
 * Opens an import run as the administrator (`admin`), with the member's and the restricted user's
 * REST calls, or reopens a journaled one (`recover: runId`) to clean it up.
 * @param {{ admin: any, member: any, restricted: any, recover?: string }} calls
 */
export async function importRun({ admin, member, restricted, recover }) {
  const runId = recover ?? randomUUID();
  const journal = journalFile(runId);
  const space = await findSpace(admin, app);
  if (!space) throw Error('Fixture space missing: run forge-test prepare.');
  const personal = await personalSpace(admin);
  const adapters = {
    page: pageAdapter(admin, space, runId),
    blogpost: blogAdapter(admin, space, runId),
    personalPage: pageAdapter(admin, personal, runId),
  };
  const run = recover
    ? new FixtureRun({ state: journal.load(), save: journal.save, adapters })
    : FixtureRun.create({
        app,
        site: confluenceTarget().host,
        projectId: space.id,
        save: journal.save,
        adapters,
        runId,
      });
  if (run.state.app !== app || run.state.runId !== runId || run.state.projectId !== space.id)
    throw Error('Journal is not a Wiki Markup Importer run in its space.');
  if (recover) return { run, cleanup: () => run.cleanup({ absentAfterMs: 120_000 }) };

  const calls = { admin, member, restricted };
  const accounts = {
    admin: await accountId(admin),
    member: await accountId(member),
    restricted: await accountId(restricted),
  };
  if (new Set(Object.values(accounts)).size !== 3)
    throw Error('Three distinct Confluence identities required.');
  let count = 0;
  const named = (name) => {
    const marker = markers.runMarker(runId, ++count);
    return { marker, title: `${marker} ${name}` };
  };
  const owned = (id) => run.state.resources.find((r) => r.id === id);

  return {
    run,
    space,
    personal,
    accounts,
    calls,
    /**
     * A disposable page created by the administrator, at the space root or under `parentId`.
     * @param {string} name
     * @param {{ parentId?: string, kind?: string }} [options]
     */
    async createPage(name, { parentId, kind = 'page' } = {}) {
      const entry = await run.create(kind, named(name));
      if (parentId) {
        run.check(`move ${entry.id} under ${parentId}`, 'sending');
        const moved = await admin(
          `/wiki/rest/api/content/${entry.id}/move/append/${parentId}`,
          'PUT',
        );
        run.check(`move ${entry.id} under ${parentId}`, moved.status);
        if (moved.status !== 200) throw Error(`Move under parent refused (HTTP ${moved.status}).`);
      }
      return { id: entry.id, title: entry.expected.title };
    },
    /** A disposable blog post by the administrator. */
    async createBlogPost(name) {
      const entry = await run.create('blogpost', named(name));
      const { body } = await admin(`/wiki/api/v2/blogposts/${entry.id}`);
      return { id: entry.id, title: entry.expected.title, webui: body?._links?.webui };
    },
    /**
     * A page the app may create, journaled under its marked title before the click that asks for
     * it. Settle it with `settle` once the dialog has answered.
     */
    intend(name, kind = 'page') {
      const expected = named(name);
      const entry = {
        kind,
        expected,
        status: 'creating',
        id: null,
        intended: new Date().toISOString(),
      };
      run.state.resources.push(entry);
      run.persist();
      return { entry, title: expected.title };
    },
    /**
     * What the app made of an intended page, by a read as the administrator: the page, or null
     * when none exists (the journal then records it as never created). Two pages fail.
     */
    async settle({ entry }) {
      const found = await run.adapters[entry.kind].find(entry.expected);
      run.check(`settle ${entry.expected.title}`, found.length);
      if (found.length > 1) throw Error('More than one page with an intended title.');
      if (!found.length) {
        entry.status = 'rejected';
        run.persist();
        return null;
      }
      if (!isId(found[0].id)) throw Error('Page ID unavailable; cleanup reconciles it.');
      entry.id = String(found[0].id);
      entry.status = 'created';
      run.persist();
      await run.adapters[entry.kind].verify(entry);
      return found[0];
    },
    /**
     * A page created by the administrator through REST from an editor-format document, under
     * `parentId`: the request the app sends, without the app. Resolves with the page read back.
     */
    async createFromAdf(name, parentId, adf) {
      const intended = this.intend(name);
      let status = null;
      try {
        ({ status } = await admin('/wiki/api/v2/pages', 'POST', {
          spaceId: space.id,
          status: 'current',
          title: intended.title,
          parentId,
          body: { representation: 'atlas_doc_format', value: JSON.stringify(adf) },
        }));
      } catch {
        // Settled below.
      }
      run.check(`create ${intended.title}`, status);
      const page = await this.settle(intended);
      if (!page) throw Error(`Page create refused (HTTP ${status}).`);
      return page;
    },
    /** Lets only these accounts view a run page, and only `update` (by default the same) edit it. */
    async restrict(pageId, accountIds, update = accountIds) {
      if (!owned(pageId)) throw Error('Only a run page can be restricted.');
      const result = await restrictPage(admin, pageId, { read: accountIds, update });
      run.check(`restrict ${pageId}`, result.outcome);
      if (result.outcome !== 'applied') throw Error(`Restriction not applied (${result.outcome}).`);
    },
    /** A new version of a run page's body, as `role`; resolves with the new version number. */
    async edit(role, pageId, storage) {
      if (!owned(pageId)) throw Error('Only a run page can be edited.');
      const call = calls[role];
      const current = await call(`/wiki/api/v2/pages/${pageId}?body-format=storage`);
      if (current.status !== 200) throw Error(`Page read refused (HTTP ${current.status}).`);
      const version = current.body.version.number;
      run.check(`edit ${pageId}`, 'sending');
      try {
        await call(`/wiki/api/v2/pages/${pageId}`, 'PUT', {
          id: pageId,
          status: 'current',
          title: current.body.title,
          body: { representation: 'storage', value: storage },
          version: { number: version + 1 },
        });
      } catch {
        // Settled by the read below.
      }
      const after = await admin(`/wiki/api/v2/pages/${pageId}`);
      run.check(`edit ${pageId}`, after.body?.version?.number ?? after.status);
      return after.body?.version?.number;
    },
    /**
     * Cleanup, after settling every intended page the journey didn't: a read after the dialog has
     * gone, since a create the journey never saw answered may still have landed.
     */
    async cleanup() {
      const open = run.state.resources.filter((r) => r.status === 'creating' && !r.id);
      if (open.length) await new Promise((resolve) => setTimeout(resolve, 5000));
      for (const entry of open) await this.settle({ entry });
      await run.cleanup();
    },
  };
}
