// The Playwright fixture for Wiki Markup Importer's journeys. `imports` opens a journaled import
// run (support/imports.mjs) and always cleans it up, also when an assertion failed.
//
// The test's own `page` and `confluence` act as the administrator (the API account);
// `pages.member` and `pages.restricted` are the member's and the restricted user's saved sessions
// as browser pages, and `imports.calls` holds all three as REST calls.
import {
  test as base,
  expect,
  confluenceCall,
  confluenceTarget,
} from '@srcplugins/atlassian-forge-test-framework/confluence';
import { importRun } from './imports.mjs';

const profiles = ['member', 'restricted'];

export const test = base.extend({
  sessions: async ({ browser }, use) => {
    const contexts = {};
    try {
      for (const profile of profiles)
        contexts[profile] = await browser.newContext({
          storageState: `${confluenceTarget().authDirectory}/${profile}.json`,
          viewport: { width: 1440, height: 1100 },
        });
      await use(contexts);
    } finally {
      for (const context of Object.values(contexts)) await context.close();
    }
  },
  pages: async ({ sessions }, use) => {
    const pages = {};
    for (const profile of profiles) {
      pages[profile] = await sessions[profile].newPage();
      pages[profile].setDefaultTimeout(15_000);
    }
    await use(pages);
  },
  imports: async ({ confluence, sessions, page }, use, info) => {
    const imports = await importRun({
      admin: confluence,
      member: confluenceCall(sessions.member.request),
      restricted: confluenceCall(sessions.restricted.request),
    });
    const started = Date.now();
    try {
      await use(imports);
    } finally {
      imports.run.state.title = info.title;
      imports.run.state.exerciseMs = Date.now() - started;
      imports.run.state.testStatus = info.status;
      imports.run.persist();
      if (info.status !== info.expectedStatus)
        await page
          .screenshot({ path: `${confluenceTarget().runs}/${imports.run.state.runId}-failure.png` })
          .catch(() => {});
      await imports.cleanup();
    }
  },
});
export { expect };
