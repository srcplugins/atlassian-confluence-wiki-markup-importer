// Every Confluence request the app makes, as the user. Reads and conversions are never retried by
// the app; the two writes, the page create and the page update, are never retried at all, and an
// answer that doesn't prove what happened is reported as uncertain.
import type { FetchAPI, RequestInit } from '@forge/api';
import { UserError, confluenceFailure, confluenceReader } from './shared/confluence.mjs';
import { needsConsent } from './shared/resolver.mjs';
import { isRecord } from './shared/response.mjs';

/** Time for the conversion's polls; the default is the real one. */
interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface ConfluenceDeps {
  api: Pick<FetchAPI, 'asUser'>;
  route: typeof import('@forge/api').route;
  clock?: Clock | undefined;
}

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
/**
 * Each conversion's time from its start to its result. Two conversions, the three reads and the
 * create fit inside Forge's 25-second invocation limit; 400 KB of table markup measured 2 s.
 */
const conversionTimeoutMs = 8_000;
/** The wait between two reads of a conversion still running. */
const pollIntervalMs = 300;
/** A conversion task id as Confluence issues it (`<number>:<uuid>_<number>_<number>`). */
const isTaskId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w:-]{1,200}$/.test(value);

/** A page as the user can read it now. */
export interface VisiblePage {
  id: string;
  title: string;
  spaceId: string;
  status: string;
  /** Set for content that is a page in the REST API but not one in the editor, such as a live doc. */
  subtype: string | null;
  parentId: string | null;
  authorId: string | null;
  /** The page's address in Confluence, or null when Confluence gave none the app accepts. */
  url: string | null;
  /** The site address that `url` is under. */
  site: string | null;
  /** The published version's number, when Confluence gave one. */
  version: number | null;
}

/** A page to import into: its published body (the editor format, as Confluence sent it). */
export interface EditablePage extends VisiblePage {
  version: number;
  body: string;
  /** Whether the user may edit it now (`update` on `page` in its permitted operations). */
  canUpdate: boolean;
}

/** One version of a page, as its history holds it. */
export interface PageVersion {
  number: number;
  authorId: string;
  /** The version comment; empty when Confluence gives none. */
  message: string;
}

/** A refusal before anything changed, with what the caller words it from. */
type Rejected = { outcome: 'rejected'; status: number; body: unknown; retryAfter: string | null };
/** What a create answered: the page, a refusal before anything changed, or no proof either way. */
type CreateOutcome =
  { outcome: 'created'; page: VisiblePage } | Rejected | { outcome: 'uncertain' };
/** What an update answered, the same way. */
type UpdateOutcome =
  { outcome: 'updated'; page: VisiblePage } | Rejected | { outcome: 'uncertain' };
/** Confluence refuses these before it changes anything; anything else may have landed. */
const refusals = [400, 401, 403, 404, 409, 413, 429];

const unreadable = () => new UserError('Confluence returned unreadable data.');
export const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
const idOf = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : isId(value)
      ? value
      : null;
const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;
// Confluence's own site address and a page path under it: anything else gives no link.
const isBase = (value: unknown): value is string =>
  typeof value === 'string' && /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/wiki$/i.test(value);
const isPath = (value: unknown): value is string =>
  typeof value === 'string' && /^\/[^\s/\\][^\s\\]*$/.test(value) && !value.startsWith('//');

function linkOf(links: unknown, base: unknown) {
  const own = isRecord(links) ? links : {};
  const site = isBase(own.base) ? own.base : isBase(base) ? base : null;
  return site && isPath(own.webui)
    ? { url: `${site}${own.webui}`, site }
    : { url: null, site: null };
}

/** A page read, or null when the value isn't one. */
function pageOf(value: unknown, base?: unknown): VisiblePage | null {
  if (!isRecord(value)) return null;
  const id = idOf(value.id);
  const spaceId = idOf(value.spaceId);
  if (!id || !spaceId || !isText(value.title, 255) || !isText(value.status, 40)) return null;
  return {
    id,
    title: value.title,
    spaceId,
    status: value.status,
    subtype: isText(value.subtype, 40) && value.subtype ? value.subtype : null,
    parentId: idOf(value.parentId),
    authorId: isText(value.authorId, 128) && value.authorId ? value.authorId : null,
    ...linkOf(value._links, base),
    version: versionOf(value.version),
  };
}

const versionOf = (value: unknown) =>
  isRecord(value) && Number.isSafeInteger(value.number) && (value.number as number) > 0
    ? (value.number as number)
    : null;

/** A page's body in the editor format, as a read answers it, or null. */
const adfBody = (value: Record<string, unknown>) =>
  isRecord(value.body) &&
  isRecord(value.body.atlas_doc_format) &&
  typeof value.body.atlas_doc_format.value === 'string'
    ? value.body.atlas_doc_format.value
    : null;

/**
 * The error for a non-2xx conversion; conversions change nothing, so none is uncertain. Worded for
 * both a new page and an import in place: a conversion runs before either write.
 */
function conversionFailure(status: number, retryAfter: string | null) {
  // The route itself gone, as Atlassian is retiring the synchronous one: said by name.
  if (status === 404 || status === 410)
    return new UserError(
      `Confluence's conversion route is unavailable (HTTP ${status}). Nothing was imported.`,
    );
  // A refusal or throttling, worded (and a 429 logged) as for any Confluence request.
  if ([401, 403, 429].includes(status)) return confluenceFailure(status, retryAfter);
  if (status === 413)
    return new UserError(
      'The markup is too large for Confluence to convert. Split it into smaller imports.',
    );
  if (status >= 500)
    return new UserError(
      `Confluence couldn't convert this markup (HTTP ${status}). Try again, or report what you pasted.`,
    );
  return new UserError(`Confluence couldn't convert this markup (HTTP ${status}).`);
}

/** A response's Retry-After header, as Confluence sent it. */
const retryAfterOf = (response: { headers?: { get(name: string): string | null } }) =>
  response.headers?.get('Retry-After') ?? null;

export function createConfluence({ api, route, clock = realClock }: ConfluenceDeps) {
  const read = confluenceReader(api);

  /** One conversion request's answer body; any failure is the user's message. */
  async function conversionStep(path: ReturnType<typeof route>, init: RequestInit) {
    let response;
    try {
      response = await api.asUser().requestConfluence(path, init);
    } catch (error) {
      if (needsConsent(error)) throw error;
      throw new UserError('Confluence connection failed. Try again.');
    }
    if (!response.ok) throw conversionFailure(response.status, retryAfterOf(response));
    try {
      return (await response.json()) as unknown;
    } catch {
      throw unreadable();
    }
  }

  return {
    /**
     * One wiki markup or storage format conversion by Confluence's own converter, through its
     * async route: start the task, then read its result until it is done or its time is up.
     */
    async convert(
      value: string,
      from: 'wiki' | 'storage',
      to: 'storage' | 'atlas_doc_format',
      spaceKey: string,
    ) {
      const deadline = clock.now() + conversionTimeoutMs;
      const query = new URLSearchParams({ spaceKeyContext: spaceKey });
      const task = await conversionStep(
        route`/wiki/rest/api/contentbody/convert/async/${to}?${query}`,
        {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ value, representation: from }),
        },
      );
      if (!isRecord(task) || !isTaskId(task.asyncId)) throw unreadable();
      const { asyncId } = task;
      for (;;) {
        const result = await conversionStep(
          route`/wiki/rest/api/contentbody/convert/async/${asyncId}`,
          { method: 'GET', headers: { Accept: 'application/json' } },
        );
        if (!isRecord(result)) throw unreadable();
        if (result.status === 'COMPLETED') {
          if (typeof result.value !== 'string') throw unreadable();
          return result.value;
        }
        // Measured: an unknown macro anywhere (the synchronous route's 500).
        if (result.status === 'FAILED')
          throw new UserError(
            "Confluence couldn't convert this markup. Try again, or report what you pasted.",
          );
        if (!['QUEUED', 'WORKING', 'RERUNNING'].includes(String(result.status))) throw unreadable();
        if (clock.now() + pollIntervalMs >= deadline)
          throw new UserError(
            'Confluence took too long to convert this markup. Nothing was imported. Try again, or split it into smaller imports.',
          );
        await clock.sleep(pollIntervalMs);
      }
    },

    /** The page, as the user can read it now. Confluence answers 404 when they can't. */
    async page(id: string) {
      const page = pageOf(await read(route`/wiki/api/v2/pages/${id}`));
      if (!page || page.id !== id) throw unreadable();
      return page;
    },

    /**
     * The page with its published body, its version and whether the user may edit it, in one read.
     * Measured: the operations are `{ results: [{ operation, targetType }] }`, and a user the page's
     * restrictions let view but not edit has no `update` on `page` there.
     */
    async editable(id: string): Promise<EditablePage> {
      const value = await read(
        route`/wiki/api/v2/pages/${id}?body-format=atlas_doc_format&include-operations=true`,
      );
      const page = pageOf(value);
      if (!page || page.id !== id || page.version === null || !isRecord(value)) throw unreadable();
      const body = adfBody(value);
      const operations = isRecord(value.operations) ? value.operations.results : undefined;
      if (body === null || !Array.isArray(operations)) throw unreadable();
      return {
        ...page,
        version: page.version,
        body,
        canUpdate: operations.some(
          (o) => isRecord(o) && o.operation === 'update' && o.targetType === 'page',
        ),
      };
    },

    /**
     * The page's one shared editor draft, in the editor format. Measured (Suggested Edits'
     * spec, and here): it equals the published body apart from Confluence's save-time attributes
     * until someone types, and then holds their unpublished text. Null when the page has none:
     * measured, a page nobody has opened in the editor since it was made with its space (a space's
     * home page) answers 404 here while the page read just before answers 200.
     */
    async draft(id: string): Promise<string | null> {
      let response;
      try {
        response = await api
          .asUser()
          .requestConfluence(
            route`/wiki/api/v2/pages/${id}?get-draft=true&body-format=atlas_doc_format`,
            { method: 'GET', headers: { Accept: 'application/json' } },
          );
      } catch (error) {
        if (needsConsent(error)) throw error;
        throw new UserError('Confluence connection failed. Try again.');
      }
      if (response.status === 404) return null;
      if (!response.ok) throw confluenceFailure(response.status, retryAfterOf(response));
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        throw unreadable();
      }
      const body = isRecord(value) && idOf(value.id) === id ? adfBody(value) : null;
      if (body === null) throw unreadable();
      return body;
    },

    /** One version from the page's history, or null when Confluence has none by that number. */
    async pageVersion(id: string, number: number): Promise<PageVersion | null> {
      let response;
      try {
        response = await api
          .asUser()
          .requestConfluence(route`/wiki/api/v2/pages/${id}/versions/${number}`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
          });
      } catch (error) {
        if (needsConsent(error)) throw error;
        throw new UserError('Confluence connection failed. Try again.');
      }
      if (response.status === 404) return null;
      if (!response.ok) throw confluenceFailure(response.status, retryAfterOf(response));
      let value: unknown;
      try {
        value = await response.json();
      } catch {
        throw unreadable();
      }
      if (
        !isRecord(value) ||
        value.number !== number ||
        typeof value.authorId !== 'string' ||
        (value.message !== undefined && value.message !== null && typeof value.message !== 'string')
      )
        throw unreadable();
      // Another user's version may carry no comment: it is still another write.
      const message = typeof value.message === 'string' ? value.message : '';
      return { number, authorId: value.authorId, message };
    },

    /** Whether the user may add pages to the space now. */
    async canAddPages(spaceId: string) {
      const body = await read(route`/wiki/api/v2/spaces/${spaceId}/operations`);
      if (!isRecord(body) || !Array.isArray(body.operations)) throw unreadable();
      return body.operations.some(
        (o) => isRecord(o) && o.operation === 'create' && o.targetType === 'page',
      );
    },

    /** Current pages in the space with exactly this title, as far as the user can see. */
    async pagesTitled(spaceId: string, title: string) {
      const query = new URLSearchParams({
        'space-id': spaceId,
        title,
        status: 'current',
        limit: '25',
      });
      const body = await read(route`/wiki/api/v2/pages?${query}`);
      if (!isRecord(body) || !Array.isArray(body.results)) throw unreadable();
      const links = isRecord(body._links) ? body._links : {};
      // A next link means Confluence left some out: a partial answer isn't an answer.
      if (typeof links.next === 'string') throw unreadable();
      const pages = body.results.map((value) => pageOf(value, links.base));
      if (pages.some((page) => page === null || page.spaceId !== spaceId)) throw unreadable();
      return pages.filter((page): page is VisiblePage => page !== null && page.title === title);
    },

    /** The one write: a new page under `parentId`. Sent once; never retried. */
    async createPage(input: { spaceId: string; parentId: string; title: string; adf: unknown }) {
      let response;
      try {
        response = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            spaceId: input.spaceId,
            status: 'current',
            title: input.title,
            parentId: input.parentId,
            body: { representation: 'atlas_doc_format', value: JSON.stringify(input.adf) },
          }),
        });
      } catch (error) {
        // Forge refused before sending: nothing reached Confluence.
        if (needsConsent(error)) throw error;
        return { outcome: 'uncertain' } satisfies CreateOutcome;
      }
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // Settled below by the status.
      }
      if (response.ok) {
        // The new page: in this space, under this parent. Confluence may store the title
        // normalized, so the title it answers is the page's, not a test of it.
        const page = pageOf(body);
        return page && page.spaceId === input.spaceId && page.parentId === input.parentId
          ? ({ outcome: 'created', page } satisfies CreateOutcome)
          : ({ outcome: 'uncertain' } satisfies CreateOutcome);
      }
      if (refusals.includes(response.status))
        return {
          outcome: 'rejected',
          status: response.status,
          body,
          retryAfter: retryAfterOf(response),
        } satisfies CreateOutcome;
      return { outcome: 'uncertain' } satisfies CreateOutcome;
    },

    /**
     * The other write: the page's next version, `version`, with this body. Sent once; never
     * retried. Measured: any number but the current one + 1 answers 409, and a user who may view
     * but not edit gets 404.
     */
    async updatePage(input: {
      id: string;
      title: string;
      version: number;
      adf: unknown;
      message: string;
    }) {
      let response;
      try {
        response = await api.asUser().requestConfluence(route`/wiki/api/v2/pages/${input.id}`, {
          method: 'PUT',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: input.id,
            status: 'current',
            title: input.title,
            body: { representation: 'atlas_doc_format', value: JSON.stringify(input.adf) },
            version: { number: input.version, message: input.message },
          }),
        });
      } catch (error) {
        if (needsConsent(error)) throw error;
        return { outcome: 'uncertain' } satisfies UpdateOutcome;
      }
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        // Settled below by the status.
      }
      if (response.ok) {
        // This page, at the version asked for.
        const page = pageOf(body);
        return page && page.id === input.id && page.version === input.version
          ? ({ outcome: 'updated', page } satisfies UpdateOutcome)
          : ({ outcome: 'uncertain' } satisfies UpdateOutcome);
      }
      if (refusals.includes(response.status))
        return {
          outcome: 'rejected',
          status: response.status,
          body,
          retryAfter: retryAfterOf(response),
        } satisfies UpdateOutcome;
      return { outcome: 'uncertain' } satisfies UpdateOutcome;
    },
  };
}

export type Confluence = ReturnType<typeof createConfluence>;
