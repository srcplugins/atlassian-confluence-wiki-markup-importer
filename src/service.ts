import { UserError, confluenceFailure } from './shared/confluence.mjs';
import { isRecord } from './shared/response.mjs';
import { needsConsent } from './shared/resolver.mjs';
import { isId, type Confluence, type PageVersion, type VisiblePage } from './integration';
import { sameDocument } from './draft';
import {
  adfLimit,
  byteLength,
  digest,
  finishAdf,
  markupLimit,
  mergeReports,
  patchStorage,
  prepareWiki,
  titleLimit,
} from './markup';
export { UserError };

/** Where the page goes: from Forge's context of the content action, never from the payload. */
interface Target {
  accountId: string;
  spaceId: string;
  spaceKey: string;
  pageId: string;
  /** Opened from the space's overview (its home page), not from the page itself. */
  overview: boolean;
}

const notAPage = 'Wiki markup import works from pages.';
const denied = "You don't have permission to add pages here.";
const taken = (name: string) =>
  `A page titled "${name}" already exists in this space. Choose another title.`;
const stale = 'The preview is out of date. Preview again.';

/** Whether a refused create's body says the title is taken (measured: errors[0].title says so). */
function namesTakenTitle(body: unknown) {
  const errors = isRecord(body) && Array.isArray(body.errors) ? body.errors : [];
  return errors.some(
    (error) =>
      isRecord(error) &&
      typeof error.title === 'string' &&
      /\bpage with this title already exists\b/i.test(error.title),
  );
}

function target(context: unknown): Target {
  const extension = isRecord(context) && isRecord(context.extension) ? context.extension : {};
  const content = isRecord(extension.content) ? extension.content : {};
  const space = isRecord(extension.space) ? extension.space : {};
  if (
    !isRecord(context) ||
    typeof context.accountId !== 'string' ||
    !context.accountId.trim() ||
    !isId(space.id) ||
    typeof space.key !== 'string' ||
    // A personal space's key may hold dots, hyphens, underscores and @ (CONFCLOUD-65569).
    !/^(?:[A-Za-z0-9]{1,255}|~[A-Za-z0-9._@-]{1,254})$/.test(space.key) ||
    !isId(content.id)
  )
    throw new UserError('Open this from a Confluence page.');
  // A blog post, or a live doc (a page with a subtype). On a space's overview Forge says `space`,
  // with the home page as the content; the page read below still has to find a page there.
  if (
    (content.type !== 'page' && content.type !== 'space') ||
    (content.subtype !== undefined && content.subtype !== null)
  )
    throw new UserError(notAPage);
  return {
    accountId: context.accountId,
    spaceId: space.id,
    spaceKey: space.key,
    pageId: content.id,
    overview: content.type === 'space',
  };
}

/** Exactly these payload fields, each a string; anything else, a target included, is refused. */
function fields<K extends string>(payload: unknown, keys: readonly K[]): Record<K, string> {
  if (
    !isRecord(payload) ||
    Object.keys(payload).length !== keys.length ||
    !keys.every((key) => typeof payload[key] === 'string')
  )
    throw new UserError('This operation accepts only the fields the dialog sends.');
  return payload as Record<K, string>;
}

function title(value: string) {
  const trimmed = value.trim();
  if (!trimmed) throw new UserError('Enter a title for the new page.');
  if (trimmed.length > titleLimit)
    throw new UserError(`The title is longer than ${titleLimit} characters.`);
  return trimmed;
}

function markup(value: string) {
  if (!value.trim()) throw new UserError('Paste the wiki markup to import.');
  if (byteLength(value) > markupLimit)
    throw new UserError('The markup is larger than 400 KB. Split it into several pages.');
  return value;
}

/** The body as it goes in the write request (a JSON string, quoted and escaped) within the limit. */
function checkSize(adf: unknown, what: string) {
  const size = byteLength(JSON.stringify(JSON.stringify(adf)));
  if (size > adfLimit)
    throw new UserError(
      `${what} (${(size / 1024 / 1024).toFixed(1)} MB; the limit is 4.5 MB). Split the markup into several pages.`,
    );
}

/** Where the markup goes on the page the dialog opened from. */
type Mode = 'append' | 'replace';
function mode(value: string): Mode {
  if (value !== 'append' && value !== 'replace')
    throw new UserError('This operation accepts only the fields the dialog sends.');
  return value;
}
/**
 * Replace from the space overview rewrites the space's home page, which no hosted journey covers
 * yet (owner, 2026-12-02): the dialog doesn't offer it there, and a direct call is refused.
 */
function placeable(at: Target, how: Mode) {
  if (how === 'replace' && at.overview)
    throw new UserError("Replacing a page's content isn't available from the space overview.");
}
/** Confluence throttled a write: logged, worded from its Retry-After, saying what didn't happen. */
const throttled = (retryAfter: string | null, nothing: string) =>
  new UserError(`${confluenceFailure(429, retryAfter).message} ${nothing}`);
/**
 * The version message an in-place import leaves in the page history, which the reconcile matches.
 * It ends with the start of the new body's digest, so another import by the same user (another
 * dialog) doesn't pass for this one unless it wrote the same body.
 */
const versionMessage = (how: Mode, bodyDigest: string) =>
  `${
    how === 'append'
      ? 'Wiki Markup Importer: added wiki markup at the end'
      : 'Wiki Markup Importer: replaced the content with wiki markup'
  } (import ${bodyDigest.slice(0, 8)})`;
const isDigest = (value: string) => /^[0-9a-f]{64}$/.test(value);
const cantEdit = "You don't have permission to edit this page.";
const changed = 'The page changed since your preview. Preview again.';
const startedEditing = 'Someone has started editing this page since your preview. Preview again.';
const isVersion = (value: string) => /^[1-9]\d{0,9}$/.test(value);
/** A version of the page by this user with this import's message: this import, landed. */
const isThisImport = (at: Target, how: Mode, bodyDigest: string, version: PageVersion) =>
  version.authorId === at.accountId && version.message === versionMessage(how, bodyDigest);

/** A published body as the page read gave it: a document, or the read is unreadable. */
function documentOf(body: string): { type: 'doc'; content: unknown[] } & Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new UserError('Confluence returned unreadable data.');
  }
  if (!isRecord(value) || value.type !== 'doc' || !Array.isArray(value.content))
    throw new UserError('Confluence returned unreadable data.');
  return value as { type: 'doc'; content: unknown[] } & Record<string, unknown>;
}

/**
 * The page's new body. Append keeps the published body exactly as read, its nodes untouched, and
 * puts the converted nodes after them; replace is the converted page alone.
 */
function combine(how: Mode, published: string, adf: { content: unknown[] }) {
  if (how === 'replace') return adf;
  const current = documentOf(published);
  return { ...current, content: [...current.content, ...adf.content] };
}

function digestOf(adf: unknown) {
  try {
    return digest(adf);
  } catch (error) {
    if (error instanceof RangeError)
      throw new UserError(
        'This page is nested too deeply to add to. Replace its content or import a new page instead.',
      );
    throw error;
  }
}

export function createService({ confluence }: { confluence: Confluence }) {
  /** The parent page and the user's permission to add pages, as Confluence says now. */
  async function checkTarget(at: Target, pageTitle: string) {
    const parent: VisiblePage = await confluence.page(at.pageId);
    if (parent.spaceId !== at.spaceId || parent.status !== 'current') throw new UserError(denied);
    if (parent.subtype !== null) throw new UserError(notAPage);
    if (!(await confluence.canAddPages(at.spaceId))) throw new UserError(denied);
    if ((await confluence.pagesTitled(at.spaceId, pageTitle)).length)
      throw new UserError(taken(pageTitle));
    return parent;
  }

  /** The page the dialog opened from, with its body, as Confluence says now; editable by the user. */
  async function checkEditable(at: Target) {
    const page = await confluence.editable(at.pageId);
    if (page.spaceId !== at.spaceId || page.status !== 'current') throw new UserError(cantEdit);
    if (page.subtype !== null) throw new UserError(notAPage);
    if (!page.canUpdate) throw new UserError(cantEdit);
    return page;
  }

  /** The markup converted and put in place, within the size limit, with its digest. */
  async function inPlace(at: Target, how: Mode, text: string, published: string) {
    const converted = await convert(at, text);
    const body = combine(how, published, converted.adf);
    if (how === 'append') checkSize(body, 'The page with the markup added is too large');
    return { converted, body, digest: digestOf(body) };
  }

  /** Whether version `previewed` + 1 of the page is this import, from its history. */
  async function landed(at: Target, how: Mode, previewed: number, bodyDigest: string) {
    const next = await confluence.pageVersion(at.pageId, previewed + 1);
    return next !== null && isThisImport(at, how, bodyDigest, next);
  }

  /** After a refused update: whether the page is now past the version the write was bound to. */
  async function movedOn(at: Target, version: number) {
    try {
      const now = (await confluence.page(at.pageId)).version;
      return now !== null && now !== version;
    } catch (error) {
      if (needsConsent(error)) throw error;
      // The refusal still stands, whatever the reason.
      return false;
    }
  }

  /** Whether the page's draft holds edits nobody has published; a page with no draft has none. */
  async function unpublished(at: Target, published: string) {
    const draft = await confluence.draft(at.pageId);
    return draft !== null && !sameDocument(draft, published);
  }

  /** Confluence's conversion with the app's passes around it, and the size limit. */
  async function convert(at: Target, text: string) {
    const prepared = prepareWiki(text);
    const storage = await confluence.convert(prepared.wiki, 'wiki', 'storage', at.spaceKey);
    const patched = patchStorage(storage, prepared.mentions);
    const raw = await confluence.convert(
      patched.storage,
      'storage',
      'atlas_doc_format',
      at.spaceKey,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UserError('Confluence returned unreadable data.');
    }
    let finished;
    let pageDigest;
    try {
      finished = finishAdf(parsed);
      pageDigest = digest(finished.adf);
    } catch (error) {
      if (error instanceof RangeError)
        throw new UserError(
          'The converted page is nested too deeply to import. Simplify the markup or split it into several pages.',
        );
      throw new UserError('Confluence returned unreadable data.');
    }
    if (!finished.adf.content.length) throw new UserError('The markup converts to an empty page.');
    checkSize(finished.adf, 'The converted page is too large');
    return {
      adf: finished.adf,
      report: mergeReports(prepared.report, patched.report, finished.report),
      digest: pageDigest,
    };
  }

  return {
    /** The page as it would be created, without creating it. */
    async preview(context: unknown, payload: unknown) {
      const at = target(context);
      const input = fields(payload, ['markup', 'title'] as const);
      const pageTitle = title(input.title);
      const text = markup(input.markup);
      const parent = await checkTarget(at, pageTitle);
      const converted = await convert(at, text);
      return { title: pageTitle, parent: parent.title, spaceKey: at.spaceKey, ...converted };
    },

    /**
     * Creates the previewed page, once. Everything is checked again first, and the markup is
     * converted again: the page is created only if it is exactly the page previewed.
     */
    async create(context: unknown, payload: unknown) {
      const at = target(context);
      const input = fields(payload, ['markup', 'title', 'digest'] as const);
      const pageTitle = title(input.title);
      const text = markup(input.markup);
      if (!/^[0-9a-f]{64}$/.test(input.digest)) throw new UserError(stale);
      const parent = await checkTarget(at, pageTitle);
      const converted = await convert(at, text);
      if (converted.digest !== input.digest) throw new UserError(stale);
      const result = await confluence.createPage({
        spaceId: at.spaceId,
        parentId: at.pageId,
        title: pageTitle,
        adf: converted.adf,
      });
      if (result.outcome === 'created') {
        const { page } = result;
        // A link only to the site the parent page was read from.
        const url = page.site !== null && page.site === parent.site ? page.url : null;
        return { status: 'created', title: page.title, url };
      }
      if (result.outcome === 'uncertain') return { status: 'uncertain', title: pageTitle };
      // A refusal: nothing was created.
      const { status } = result;
      if ([401, 403, 404].includes(status)) throw new UserError(denied);
      if (status === 413)
        throw new UserError(
          'The converted page is too large for Confluence. Split the markup into several pages.',
        );
      if (status === 429) throw throttled(result.retryAfter, 'Nothing was created.');
      // Most often a page with this title made since the check (another tab, another person).
      if (status === 400 || status === 409) {
        let found = false;
        try {
          found = (await confluence.pagesTitled(at.spaceId, pageTitle)).length > 0;
        } catch (error) {
          if (needsConsent(error)) throw error;
          // The refusal still stands.
        }
        if (found) throw new UserError(taken(pageTitle));
        // A title the user can't see: archived, or on a page restricted from them.
        if (namesTakenTitle(result.body))
          throw new UserError(
            `A page titled "${pageTitle}" already exists in this space, perhaps archived or restricted. Choose another title.`,
          );
      }
      throw new UserError(`Confluence refused the page (HTTP ${status}). Nothing was created.`);
    },

    /**
     * After an uncertain create: whether the page exists, read-only. Matched by title in the space,
     * created by this user under this page. The create refuses a title already taken, so a page that
     * matches is this import's; no clock is compared. Confluence lists a new page a second or two
     * after creating it (measured), so "absent" means "not listed yet", never "not created".
     */
    async reconcile(context: unknown, payload: unknown) {
      const at = target(context);
      const input = fields(payload, ['title'] as const);
      const pageTitle = title(input.title);
      const [page] = await confluence.pagesTitled(at.spaceId, pageTitle);
      if (!page) return { status: 'absent', title: pageTitle };
      if (page.authorId === at.accountId && page.parentId === at.pageId)
        return { status: 'created', title: page.title, url: page.url };
      return { status: 'taken', title: pageTitle };
    },

    /**
     * The page the dialog opened from as it would be with the markup at its end, or in place of
     * its content, without changing it. Answers the converted part only (the rest is the page
     * behind the dialog), the version read, the digest of the whole new body, and whether the page
     * has unpublished edits.
     */
    async previewUpdate(context: unknown, payload: unknown) {
      const at = target(context);
      const input = fields(payload, ['mode', 'markup'] as const);
      const how = mode(input.mode);
      placeable(at, how);
      const text = markup(input.markup);
      const page = await checkEditable(at);
      const placed = await inPlace(at, how, text, page.body);
      return {
        mode: how,
        title: page.title,
        spaceKey: at.spaceKey,
        adf: placed.converted.adf,
        report: placed.converted.report,
        digest: placed.digest,
        version: page.version,
        unpublished: await unpublished(at, page.body),
      };
    },

    /**
     * Writes the previewed body as the page's next version, once. The page must still be at the
     * version previewed and the markup must give the same body; a preview that showed no
     * unpublished edits is refused once some appear. Never merges: anything changed means
     * preview again, unless the change is this very import (an earlier press whose answer was
     * lost), which answers updated without a second write.
     */
    async update(context: unknown, payload: unknown) {
      const at = target(context);
      const input = fields(payload, ['mode', 'markup', 'digest', 'version', 'warned'] as const);
      const how = mode(input.mode);
      placeable(at, how);
      const text = markup(input.markup);
      if (
        !isDigest(input.digest) ||
        !isVersion(input.version) ||
        (input.warned !== 'true' && input.warned !== 'false')
      )
        throw new UserError(stale);
      const page = await checkEditable(at);
      const previewed = Number(input.version);
      if (page.version !== previewed) {
        if (page.version > previewed && (await landed(at, how, previewed, input.digest)))
          return { status: 'updated', mode: how, title: page.title };
        throw new UserError(changed);
      }
      const placed = await inPlace(at, how, text, page.body);
      if (placed.digest !== input.digest) throw new UserError(stale);
      if (input.warned === 'false' && (await unpublished(at, page.body)))
        throw new UserError(startedEditing);
      const result = await confluence.updatePage({
        id: at.pageId,
        title: page.title,
        version: page.version + 1,
        adf: placed.body,
        message: versionMessage(how, placed.digest),
      });
      if (result.outcome === 'updated')
        return { status: 'updated', mode: how, title: result.page.title };
      if (result.outcome === 'uncertain')
        return { status: 'uncertain', mode: how, version: page.version };
      // A refusal: nothing changed.
      const { status } = result;
      // The version check above makes a version conflict the least likely 409; Atlassian also
      // documents 409 for a space that needs approval before publishing. Changed only when a read
      // shows the page moved on.
      // A move by this very import (another dialog with the same preview) means it's in the page.
      if (status === 409 && (await movedOn(at, page.version))) {
        if (await landed(at, how, page.version, placed.digest))
          return { status: 'updated', mode: how, title: page.title };
        throw new UserError(changed);
      }
      if ([401, 403, 404].includes(status)) throw new UserError(cantEdit);
      if (status === 413)
        throw new UserError('The updated page is too large for Confluence. Nothing was changed.');
      if (status === 429) throw throttled(result.retryAfter, 'Nothing was changed.');
      throw new UserError(`Confluence refused the change (HTTP ${status}). Nothing was changed.`);
    },

    /**
     * After an uncertain update: whether it landed, read-only. Version + 1 by this user with this
     * import's message (its mode and the start of its body's digest) is this import's; version + 1
     * by anyone else, or without the message, means Confluence gave that number to another write,
     * so this one didn't land. No version + 1 and the page still at the version previewed: not
     * changed (yet). Answers the title only: the dialog knows the mode.
     */
    async reconcileUpdate(context: unknown, payload: unknown) {
      const at = target(context);
      const input = fields(payload, ['mode', 'version', 'digest'] as const);
      const how = mode(input.mode);
      if (!isVersion(input.version) || !isDigest(input.digest)) throw new UserError(stale);
      const previewed = Number(input.version);
      const page = await confluence.page(at.pageId);
      if (page.version === null) throw new UserError('Confluence returned unreadable data.');
      const next = await confluence.pageVersion(at.pageId, previewed + 1);
      if (next)
        return {
          status: isThisImport(at, how, input.digest, next) ? 'updated' : 'changed',
          title: page.title,
        };
      return { status: page.version === previewed ? 'unchanged' : 'changed', title: page.title };
    },
  };
}
