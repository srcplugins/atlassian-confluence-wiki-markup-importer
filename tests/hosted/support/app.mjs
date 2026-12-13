// Wiki Markup Importer's dialog in Confluence, driven as a person would, and the app's resolver
// answers observed on the wire. A resolver answer is what the app shows; the journeys still prove
// every Confluence fact with their own independent reads.
import {
  expect,
  confluenceTarget,
  installation,
  pagePath,
} from '@srcplugins/atlassian-forge-test-framework/confluence';

const app = 'wiki-markup-importer';

// The Forge invocation request for one resolver function of this installation, or null.
function invocation(request) {
  try {
    const input = request.postDataJSON()?.variables?.input;
    const t = installation(app);
    if (
      typeof input?.payload?.call?.functionKey !== 'string' ||
      input.payload.context?.environmentId !== t.environmentId ||
      !String(input.extensionId ?? '').includes(t.appId)
    )
      return null;
    return input;
  } catch {
    return null;
  }
}

/**
 * Runs `exercise` and returns the envelope (`{ ok, value }` or `{ ok, error }`) of the first
 * `action` resolver answer it causes, successful or not.
 */
export async function answer(page, action, exercise, { timeout = 90_000 } = {}) {
  /** @type {any} The envelope, set by the response predicate. */
  let result;
  const response = page.waitForResponse(
    async (candidate) => {
      if (invocation(candidate.request())?.payload.call.functionKey !== action) return false;
      try {
        const body = (await candidate.json())?.data?.invokeExtension?.response?.body;
        if (typeof body?.ok !== 'boolean') return false;
        result = body;
        return true;
      } catch {
        return false;
      }
    },
    { timeout },
  );
  await Promise.all([response, exercise()]);
  return result;
}

/** Every `action` invocation the page sends from now on, counted. Returns a function to read it. */
export function countInvocations(page, action) {
  let count = 0;
  page.on('request', (request) => {
    if (invocation(request)?.payload.call.functionKey === action) count++;
  });
  return () => count;
}

/** The dialog's own controls, by their labels. */
export const dialog = (page) => ({
  title: page.getByRole('textbox', { name: 'Title of the new page' }),
  markup: page.getByRole('textbox', { name: 'Wiki markup' }),
  preview: page.getByRole('button', { name: 'Preview', exact: true }),
  create: page.getByRole('button', { name: 'Create page', exact: true }),
  append: page.getByRole('radio', { name: 'Add to the end of this page', exact: true }),
  replace: page.getByRole('radio', { name: "Replace this page's content", exact: true }),
  addToPage: page.getByRole('button', { name: 'Add to page', exact: true }),
  replaceContent: page.getByRole('button', { name: 'Replace content', exact: true }),
});

/**
 * Chooses where the markup goes on this page (`append` or `replace`), fills it and presses
 * Preview; resolves with the `previewUpdate` answer.
 */
export async function previewInPlace(page, where, markup) {
  const form = dialog(page);
  // UI Kit's group is controlled through the bridge, so the checked state follows the click a
  // moment later; check() would see no change and fail.
  await form[where].click({ timeout: 45_000 });
  await expect(form[where]).toBeChecked();
  await expect(form.title).toHaveCount(0);
  await form.markup.fill(markup, { timeout: 120_000 });
  return answer(page, 'previewUpdate', () => form.preview.click());
}

/**
 * Opens a page (or, with `path`, any Confluence address) and the importer from its More actions
 * menu: Apps, then this installation's item. Confluence names every environment's item but
 * production's with its environment ("Import wiki markup (Development)").
 * @param {import('@playwright/test').Page} page
 * @param {{ spaceKey?: string, pageId?: string, path?: string }} where
 */
export async function openImporter(page, { spaceKey, pageId, path }) {
  await page.goto(`${confluenceTarget().site}${path ?? pagePath(spaceKey, pageId)}`, {
    waitUntil: 'domcontentloaded',
  });
  const name =
    installation(app).environment === 'production'
      ? 'Import wiki markup'
      : 'Import wiki markup (Development)';
  // The page's own More actions, after the sidebar's. A click before the page is ready opens
  // nothing, so it is pressed again until the menu shows.
  const more = page.getByRole('button', { name: 'More actions', exact: true }).last();
  const apps = page.getByRole('menuitem', { name: 'Apps', exact: true });
  await expect(async () => {
    if (!(await apps.isVisible())) await more.click({ timeout: 10_000 });
    await expect(apps).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 60_000, intervals: [1000, 2000, 3000] });
  await apps.click();
  await page.getByRole('menuitem', { name, exact: true }).click();
  await page.getByRole('dialog').first().waitFor({ timeout: 45_000 });
}

/** Fills the form and presses Preview; resolves with the `preview` answer. */
export async function preview(page, title, markup) {
  const form = dialog(page);
  await form.title.fill(title, { timeout: 45_000 });
  // Large pastes are slow in UI Kit's text area (Behavior and limits in the spec): 95 KB of table
  // markup took up to 38 s on the dev box and more than 180 s on the CI runner.
  await form.markup.fill(markup, { timeout: 480_000 });
  return answer(page, 'preview', () => form.preview.click());
}
