// Inputs for the shared needs-consent contract (tests/consent.test.mjs): what reaches each host
// request. A new page: the parent page, the space's operations and the title check, two
// conversions (start and result each), then the create and, after a 409, the title check again.
// In place: the page with its body, two conversions, the draft, the update and, after a 409, the
// page and its next version. The reconciles read only.
const { digest } = await import('../src/markup.ts');

export const context = {
  extension: {
    type: 'confluence:contentAction',
    content: { id: '100', type: 'page', subtype: null },
    space: { id: '42', key: 'TEST' },
  },
};

const base = 'https://example.atlassian.net/wiki';
const ok = (body) => ({ status: 200, body });
const page = (more = {}) => ({
  id: '100',
  title: 'Runbooks',
  spaceId: '42',
  status: 'current',
  parentId: '1',
  authorId: 'someone',
  version: { number: 7, message: '', authorId: 'someone' },
  _links: { base, webui: '/spaces/TEST/pages/100/Runbooks' },
  ...more,
});
const adf = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }],
};
const existing = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Existing' }] }],
};
const published = JSON.stringify(existing);
const appended = { ...existing, content: [...existing.content, ...adf.content] };
const conversions = [
  ok({ asyncId: 's1' }),
  ok({ status: 'COMPLETED', value: '<p>Body</p>' }),
  ok({ asyncId: 'a1' }),
  ok({ status: 'COMPLETED', value: JSON.stringify(adf) }),
];
const checks = [
  ok(page()),
  ok({ operations: [{ operation: 'create', targetType: 'page' }] }),
  ok({ results: [], _links: { base } }),
];
const editable = ok(
  page({
    body: { atlas_doc_format: { representation: 'atlas_doc_format', value: published } },
    operations: { results: [{ operation: 'update', targetType: 'page' }] },
  }),
);
const draft = ok({
  id: '100',
  status: 'draft',
  body: { atlas_doc_format: { representation: 'atlas_doc_format', value: published } },
});

export const resolvers = {
  preview: { payload: { markup: 'Body', title: 'Imported' }, answers: [...checks, ...conversions] },
  create: [
    // Created.
    {
      payload: { markup: 'Body', title: 'Imported', digest: digest(adf) },
      answers: [...checks, ...conversions],
    },
    // Refused with 409: the title is checked again.
    {
      payload: { markup: 'Body', title: 'Imported', digest: digest(adf) },
      answers: [...checks, ...conversions, { status: 409, body: {} }],
    },
  ],
  reconcile: { payload: { title: 'Imported' } },
  previewUpdate: {
    payload: { mode: 'append', markup: 'Body' },
    answers: [editable, ...conversions],
  },
  update: [
    // The page moved past the version previewed: its next version is read.
    {
      payload: {
        mode: 'append',
        markup: 'Body',
        digest: digest(appended),
        version: '6',
        warned: 'false',
      },
      answers: [editable],
    },
    // Written, refused with 409, and the page has moved on: its next version is read.
    {
      payload: {
        mode: 'append',
        markup: 'Body',
        digest: digest(appended),
        version: '7',
        warned: 'false',
      },
      answers: [
        editable,
        ...conversions,
        draft,
        { status: 409, body: {} },
        ok(page({ version: { number: 8 } })),
      ],
    },
  ],
  reconcileUpdate: {
    payload: { mode: 'append', version: '7', digest: digest(appended) },
    answers: [ok(page())],
  },
};
