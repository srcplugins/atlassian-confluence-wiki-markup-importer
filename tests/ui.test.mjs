// src/app.tsx, executed: the real component under React and @forge/react's own reconciler, with a
// fake Forge bridge (the one global the UI kit and @forge/bridge talk to). The test presses the
// buttons the reconciler hands the host and reads what the dialog shows, so the write rules that
// live only in the UI (Create page hidden until a preview, any edit clears it, one create per
// press, an uncertain create is read back and never sent again) fail here when they break.
import './support/typescript-loader.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { hostField } from './support/host-field.mjs';

// Forge bundles app.tsx with webpack; here TypeScript compiles the JSX and the default import of
// the CommonJS UI kit gets its `default`, as the bundler gives it.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^\.{1,2}\/[^.]+$/.test(specifier) && /\.tsx(\?|$)/.test(context.parentURL ?? ''))
      return nextResolve(`${specifier}.ts`, context);
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!/\.tsx(\?|$)/.test(url)) return nextLoad(url, context);
    const source = readFileSync(fileURLToPath(url.replace(/\?.*$/, '')), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        jsx: ts.JsxEmit.React,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    });
    return {
      format: 'module',
      shortCircuit: true,
      source: outputText.replace(
        'ForgeReconciler.render(',
        '(ForgeReconciler.default ?? ForgeReconciler).render(',
      ),
    };
  },
});

const page = {
  type: 'confluence:contentAction',
  content: { id: '100', type: 'page' },
  space: { id: '42', key: 'TEST' },
};
let bridge = { doc: null, invokes: [], answer: async () => ({}), extension: page };
globalThis.self = globalThis;
globalThis.__bridge = {
  callBridge: async (command, data) => {
    if (command === 'reconcile') {
      bridge.doc = data.forgeDoc;
      bridge.fields?.forEach((field) => field.render());
    }
    // A function stands for a context Forge hasn't answered yet.
    else if (command === 'getContext')
      return typeof bridge.extension === 'function'
        ? bridge.extension()
        : { extension: bridge.extension };
    else if (command === 'invoke') {
      bridge.invokes.push({ functionKey: data.functionKey, payload: data.payload });
      return bridge.answer(data.functionKey, data.payload);
    }
    return undefined;
  },
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
let dialogs = 0;
/** Opens a new dialog. `answer(functionKey, payload)` is the resolver; it may return a promise. */
async function open(answer, extension = page) {
  const mine = { doc: null, invokes: [], answer, extension };
  bridge = mine;
  await import(`../src/app.tsx?dialog=${++dialogs}`);
  await settle();
  const all = (node = mine.doc, out = []) => {
    if (!node) return out;
    out.push(node);
    (node.children ?? []).forEach((child) => all(child, out));
    return out;
  };
  // The dialog shows a spinner until Forge answers getContext, which a loaded CI runner can take
  // well over one settle to do (Verify 46346917969). Wait for the answer, within a bound; a context
  // that never answers (a function) keeps the spinner on purpose.
  if (typeof extension !== 'function')
    for (const deadline = Date.now() + 5_000; Date.now() < deadline; await settle())
      if (mine.doc && !all().some((node) => node.type === 'Spinner')) break;
  const textOf = (node) =>
    node.type === 'String' ? node.props.text : (node.children ?? []).map(textOf).join('');
  const button = (label) =>
    all().find((node) => node.type === 'LoadingButton' && textOf(node) === label);
  const field = (type) => all().find((node) => node.type === type);
  // The two text fields as the page shows them.
  const title = hostField(() => field('Textfield'));
  const markup = hostField(() => field('TextArea'));
  mine.fields = [title, markup];
  const host = { title, markup };
  return {
    host,
    invokes: mine.invokes,
    calls: (key) => mine.invokes.filter((call) => call.functionKey === key),
    text: () => textOf(mine.doc),
    types: () => all().map((node) => node.type),
    all: () => all(),
    button,
    field,
    link: () => all().find((node) => node.type === 'Link')?.props.href,
    message: () => {
      const node = all().find((n) => n.type === 'SectionMessage');
      return node
        ? { appearance: node.props.appearance, text: (node.props.title ?? '') + textOf(node) }
        : null;
    },
    async press(label) {
      const node = button(label);
      assert.ok(node, `no ${label} button`);
      node.props.onClick();
      await settle();
    },
    /** Puts `value` in a field in one event, as a paste does. */
    async type(what, value) {
      host[what].enter(value);
      await settle();
    },
    /** The text the page shows in a field. */
    value: (what) => host[what].shown(),
    async fill(newTitle = 'Imported', newMarkup = 'h1. Title') {
      await this.type('title', newTitle);
      await this.type('markup', newMarkup);
    },
  };
}

const digest = 'a'.repeat(64);
const adf = {
  type: 'doc',
  version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }],
};
const previewed = (more = {}) => ({
  ok: true,
  value: {
    title: 'Imported',
    parent: 'Runbooks',
    spaceKey: 'TEST',
    adf,
    report: [],
    digest,
    ...more,
  },
});
const url = 'https://example.atlassian.net/wiki/spaces/TEST/pages/200/Imported';
const created = { ok: true, value: { status: 'created', title: 'Imported', url } };
const resolver = (answers) => async (key, payload) => {
  const next = answers[key];
  const value = typeof next === 'function' ? await next(payload) : next;
  if (value instanceof Error) throw value;
  return value;
};
const deferred = () => {
  let release;
  const promise = new Promise((resolve) => (release = resolve));
  return { promise, release };
};

test('Create page shows only after a preview, and any edit takes it and the preview away', async () => {
  const ui = await open(resolver({ preview: previewed() }));
  assert.equal(ui.button('Create page'), undefined);
  assert.ok(!ui.types().includes('AdfRenderer'));
  await ui.fill();
  assert.equal(ui.button('Create page'), undefined);
  await ui.press('Preview');
  assert.deepEqual(ui.invokes, [
    { functionKey: 'preview', payload: { markup: 'h1. Title', title: 'Imported' } },
  ]);
  assert.ok(ui.button('Create page'));
  assert.match(ui.text(), /New page "Imported" under "Runbooks" in space TEST\./);
  assert.match(ui.text(), /Everything converted\./);
  assert.ok(ui.types().includes('AdfRenderer'));
  for (const [what, value] of [
    ['title', 'Imported 2'],
    ['markup', 'h1. Title!'],
  ]) {
    await ui.type(what, value);
    assert.equal(ui.button('Create page'), undefined, `after editing the ${what}`);
    assert.ok(!ui.types().includes('AdfRenderer'), `after editing the ${what}`);
    assert.equal(ui.calls('create').length, 0);
    await ui.press('Preview');
    assert.ok(ui.button('Create page'));
  }
});

test('a preview that answers after an edit is not shown, and cannot be created', async () => {
  const gate = deferred();
  const ui = await open(resolver({ preview: () => gate.promise }));
  await ui.fill();
  await ui.press('Preview');
  await ui.type('markup', 'h1. Another page');
  gate.release(previewed());
  await settle();
  assert.equal(ui.button('Create page'), undefined);
  assert.ok(!ui.types().includes('AdfRenderer'));
  assert.equal(ui.calls('create').length, 0);
});

test('what is missing or too large is said without a request', async () => {
  const ui = await open(resolver({ preview: previewed() }));
  for (const [title, markup, said] of [
    ['', 'x', 'Enter a title for the new page.'],
    ['  ', 'x', 'Enter a title for the new page.'],
    ['T', ' \n', 'Paste the wiki markup to import.'],
    ['T'.repeat(256), 'x', 'The title is longer than 255 characters.'],
    [
      'T',
      'x'.repeat(400 * 1024 + 1),
      'The markup is larger than 400 KB. Split it into several pages.',
    ],
    [
      'T',
      'é'.repeat(200 * 1024 + 1),
      'The markup is larger than 400 KB. Split it into several pages.',
    ],
  ]) {
    await ui.fill(title, markup);
    await ui.press('Preview');
    assert.deepEqual(ui.message(), { appearance: 'error', text: said });
    assert.equal(ui.button('Create page'), undefined);
  }
  assert.equal(ui.invokes.length, 0);
  await ui.fill('T'.repeat(255), 'x'.repeat(400 * 1024));
  await ui.press('Preview');
  assert.equal(ui.invokes.length, 1);
});

test('the report lists each item with its count and never hides Create page', async () => {
  const report = [
    { kind: 'macro', name: 'html', count: 2 },
    { kind: 'attachment', name: 'a.png', count: 1 },
    { kind: 'username', name: 'jsmith', count: 3 },
    { kind: 'unsupported', name: 'content', count: 1 },
  ];
  const ui = await open(resolver({ preview: previewed({ report }) }));
  await ui.fill();
  await ui.press('Preview');
  const text = ui.text();
  assert.match(text, /Not converted as written/);
  assert.match(text, /Macro \{html\} kept as text \(2 tags\)\./);
  assert.match(text, /Attachment "a\.png" shown as a placeholder: attachments aren't imported\./);
  assert.match(text, /User name @jsmith kept as text \(3 times\)/);
  assert.match(text, /Content Confluence couldn't convert, kept as text\./);
  assert.ok(ui.button('Create page'));
});

test('one press of Create page sends the previewed markup, title and digest; repeats are ignored', async () => {
  const gate = deferred();
  const ui = await open(resolver({ preview: previewed(), create: () => gate.promise }));
  await ui.fill('  Imported ', 'h1. Title');
  await ui.press('Preview');
  const create = ui.button('Create page');
  create.props.onClick();
  create.props.onClick();
  await settle();
  await ui.press('Create page');
  await ui.press('Preview');
  assert.deepEqual(ui.invokes.slice(1), [
    { functionKey: 'create', payload: { markup: 'h1. Title', title: '  Imported ', digest } },
  ]);
  assert.equal(ui.button('Create page').props.isLoading, true);
  gate.release(created);
  await settle();
  assert.deepEqual(ui.message(), {
    appearance: 'success',
    text: 'Created "Imported".Open the new page',
  });
  assert.equal(ui.link(), url);
  assert.equal(ui.value('title'), '');
  assert.equal(ui.value('markup'), '');
  assert.equal(ui.button('Create page'), undefined);
  assert.equal(ui.calls('create').length, 1);
  assert.equal(ui.calls('reconcile').length, 0);
});

test('a created page without a usable address says where to find it', async () => {
  const ui = await open(
    resolver({
      preview: previewed(),
      create: { ok: true, value: { ...created.value, url: null } },
    }),
  );
  await ui.fill();
  await ui.press('Preview');
  await ui.press('Create page');
  assert.equal(ui.link(), undefined);
  assert.match(ui.message().text, /Created "Imported"\.Find it under this page in the page tree\./);
});

test('a refusal is shown, nothing is read back, and only a stale preview is cleared', async () => {
  for (const [error, cleared] of [
    ['A page titled "Imported" already exists in this space. Choose another title.', false],
    ["You don't have permission to add pages here.", false],
    ['Confluence is busy (HTTP 429). Try again later. Nothing was created.', false],
    ['The preview is out of date. Preview again.', true],
  ]) {
    const ui = await open(resolver({ preview: previewed(), create: { ok: false, error } }));
    await ui.fill();
    await ui.press('Preview');
    await ui.press('Create page');
    assert.deepEqual(ui.message(), { appearance: 'error', text: error });
    assert.equal(ui.button('Create page') === undefined, cleared, error);
    assert.equal(ui.value('markup'), 'h1. Title', 'the markup stays');
    assert.equal(ui.calls('create').length, 1);
    assert.equal(ui.calls('reconcile').length, 0);
  }
});

// Every way the create can end without the app's own answer.
const uncertainCreates = {
  'the resolver says uncertain': { ok: true, value: { status: 'uncertain', title: 'Imported' } },
  'the invoke fails': Error('Invocation timed out'),
  'no envelope': null,
  'a malformed envelope': { ok: true },
  'an unknown status': { ok: true, value: { status: 'queued', title: 'Imported' } },
  'created without a title': { ok: true, value: { status: 'created', url } },
  'created with a script address': {
    ok: true,
    value: { ...created.value, url: 'javascript:alert(1)' },
  },
  'an error that is not text': { ok: false, error: { message: 'x' } },
};
const unknown =
  "We still can't tell whether the page was created. Check again, or look in the page tree, before creating it again.Check again";
const reconciles = {
  created: [created, { appearance: 'success', text: 'Created "Imported".Open the new page' }, true],
  taken: [
    { ok: true, value: { status: 'taken', title: 'Imported' } },
    { appearance: 'error', text: 'A page titled "Imported" already exists in this space.' },
    false,
  ],
  // Not listed yet is not "not created": Confluence lists a new page a second or two later.
  absent: [
    { ok: true, value: { status: 'absent', title: 'Imported' } },
    {
      appearance: 'warning',
      text: "Confluence doesn't list the page yet; a new page can take a few seconds to appear. Check again, or look in the page tree, before creating it again.Check again",
    },
    false,
  ],
  'the read is refused': [
    { ok: false, error: 'Confluence is unavailable (HTTP 503). Try again later.' },
    { appearance: 'warning', text: unknown },
    false,
  ],
  'the read fails': [
    Error('Invocation timed out'),
    { appearance: 'warning', text: unknown },
    false,
  ],
  'a malformed answer': [
    { ok: true, value: { status: 'uncertain', title: 'Imported' } },
    { appearance: 'warning', text: unknown },
    false,
  ],
};

test('an uncertain create is read back once and never sent again, with a message for each outcome', async () => {
  for (const [how, answer] of Object.entries(uncertainCreates))
    for (const [found, [reconciled, message, cleared]] of Object.entries(reconciles)) {
      const gate = deferred();
      const ui = await open(
        resolver({ preview: previewed(), create: answer, reconcile: () => gate.promise }),
      );
      await ui.fill();
      await ui.press('Preview');
      await ui.press('Create page');
      const name = `${how}, then ${found}`;
      assert.deepEqual(
        ui.message(),
        {
          appearance: 'information',
          text: "We couldn't confirm whether the page was created. Checking…",
        },
        name,
      );
      // Still checking: a press of either button sends nothing.
      await ui.press('Create page');
      await ui.press('Preview');
      gate.release(reconciled);
      await settle();
      assert.deepEqual(ui.message(), message, name);
      assert.deepEqual(
        ui.invokes.map((call) => call.functionKey),
        ['preview', 'create', 'reconcile'],
        name,
      );
      // The title only: no browser clock decides which page is this import's.
      assert.deepEqual(ui.calls('reconcile')[0].payload, { title: 'Imported' }, name);
      assert.equal(ui.value('markup'), cleared ? '' : 'h1. Title', name);
    }
});

test('on a blog post or a live doc there is no form and no call', async () => {
  for (const content of [
    { id: '1', type: 'blogpost' },
    { id: '1', type: 'page', subtype: 'live' },
    { id: '1', type: 'whiteboard' },
  ]) {
    const ui = await open(resolver({}), { ...page, content });
    assert.deepEqual(ui.message(), {
      appearance: 'information',
      text: 'Wiki markup import works from pages.',
    });
    assert.ok(!ui.types().includes('TextArea'));
    assert.equal(ui.button('Preview'), undefined);
    assert.equal(ui.invokes.length, 0);
  }
  const overview = await open(resolver({}), { ...page, content: { id: '1', type: 'space' } });
  assert.ok(overview.button('Preview'));
});

test('a preview that fails says why, or that the connection was lost; nothing can be created', async () => {
  for (const [answer, said] of [
    [
      { ok: false, error: 'Confluence is busy (HTTP 429). Try again later.' },
      'Confluence is busy (HTTP 429). Try again later.',
    ],
    [Error('SECRET internal detail'), "The markup couldn't be converted. Try again."],
    [{ ok: true, value: { title: 'Imported' } }, "The markup couldn't be converted. Try again."],
    [previewed({ digest: 'short' }), "The markup couldn't be converted. Try again."],
    [previewed({ adf: { type: 'paragraph' } }), "The markup couldn't be converted. Try again."],
  ]) {
    const ui = await open(resolver({ preview: answer }));
    await ui.fill();
    await ui.press('Preview');
    assert.deepEqual(ui.message(), { appearance: 'error', text: said });
    assert.equal(ui.button('Create page'), undefined);
    assert.equal(ui.button('Preview').props.isLoading, false);
  }
});

test('after an uncertain create, a page not found yet is never called absent, and Check again only reads', async () => {
  let found = { ok: true, value: { status: 'absent', title: 'Imported' } };
  const ui = await open(
    resolver({
      preview: previewed(),
      create: { ok: true, value: { status: 'uncertain', title: 'Imported' } },
      reconcile: () => found,
    }),
  );
  await ui.fill();
  await ui.press('Preview');
  await ui.press('Create page');
  assert.doesNotMatch(ui.text(), /wasn't created/);
  assert.equal(ui.message()?.appearance, 'warning');
  // Confluence lists a new page a second or two after creating it (measured): look again.
  found = created;
  await ui.press('Check again');
  assert.deepEqual(ui.message(), {
    appearance: 'success',
    text: 'Created "Imported".Open the new page',
  });
  assert.deepEqual(
    ui.invokes.map((call) => call.functionKey),
    ['preview', 'create', 'reconcile', 'reconcile'],
  );
  assert.deepEqual(ui.calls('reconcile')[0].payload, { title: 'Imported' });
});

test('until Forge says where the dialog is, it shows neither the form nor "works from pages"', async () => {
  const gate = deferred();
  const ui = await open(resolver({}), () => gate.promise);
  assert.equal(ui.message(), null);
  assert.ok(!ui.types().includes('TextArea'));
  assert.equal(ui.button('Preview'), undefined);
  gate.release({ extension: page });
  await settle();
  assert.ok(ui.types().includes('TextArea'));
  assert.equal(ui.message(), null);
});

test('the fields are locked while a create runs, so nothing typed then is lost', async () => {
  const gate = deferred();
  const ui = await open(resolver({ preview: previewed(), create: () => gate.promise }));
  await ui.fill();
  await ui.press('Preview');
  await ui.press('Create page');
  assert.equal(ui.field('Textfield').props.isDisabled, true);
  assert.equal(ui.field('TextArea').props.isDisabled, true);
  gate.release(created);
  await settle();
  assert.notEqual(ui.field('Textfield').props.isDisabled, true);
  assert.notEqual(ui.field('TextArea').props.isDisabled, true);
});

test('the preview scrolls a wide page sideways inside its box instead of running past the dialog', async () => {
  const ui = await open(resolver({ preview: previewed() }));
  await ui.fill();
  await ui.press('Preview');
  const box = ui
    .all()
    .find((node) => node.type === 'Box' && node.children?.some((c) => c.type === 'AdfRenderer'));
  assert.ok(box, 'the preview sits in its own box');
  assert.equal(
    JSON.stringify(box.props.xcss).includes('"overflowX":"auto"'),
    true,
    JSON.stringify(box.props.xcss),
  );
});

// In place: the markup at the end of the page the dialog opened from, or in place of its content.
const choose = async (ui, where) => {
  const group = ui.field('RadioGroup');
  assert.ok(group, 'the choice of where it goes');
  group.props.onChange({ target: { value: where } });
  await settle();
};
const placed = (more = {}) => ({
  ok: true,
  value: {
    mode: 'append',
    title: 'Runbooks',
    spaceKey: 'TEST',
    adf,
    report: [],
    digest,
    version: 7,
    unpublished: false,
    ...more,
  },
});
const updatedAnswer = (mode = 'append') => ({
  ok: true,
  value: { status: 'updated', mode, title: 'Runbooks' },
});

test('where it goes: three choices, a new page by default; in place hides the title', async () => {
  const ui = await open(resolver({}));
  const group = ui.field('RadioGroup');
  assert.equal(group.props.value, 'new');
  assert.deepEqual(
    group.props.options.map((o) => [o.value, o.label]),
    [
      ['new', 'New child page'],
      ['append', 'Add to the end of this page'],
      ['replace', "Replace this page's content"],
    ],
  );
  assert.match(ui.text(), /Where should it go\?/);
  assert.ok(ui.field('Textfield'));
  await choose(ui, 'append');
  assert.equal(ui.field('Textfield'), undefined);
  await choose(ui, 'new');
  assert.ok(ui.field('Textfield'));
});

test('from the space overview, replacing the home page is not offered (owner, 2026-12-02)', async () => {
  const ui = await open(resolver({}), { ...page, content: { id: '100', type: 'space' } });
  assert.deepEqual(
    ui.field('RadioGroup').props.options.map((o) => o.value),
    ['new', 'append'],
  );
});

test('append: a preview of the added part, then one Add to page with the preview’s version and digest', async () => {
  const gate = deferred();
  const ui = await open(resolver({ previewUpdate: placed(), update: () => gate.promise }));
  await choose(ui, 'append');
  await ui.type('markup', 'h1. Title');
  await ui.press('Preview');
  assert.deepEqual(ui.invokes, [
    { functionKey: 'previewUpdate', payload: { mode: 'append', markup: 'h1. Title' } },
  ]);
  assert.match(
    ui.text(),
    /Adds to the end of "Runbooks" in space TEST, after the current content\. The preview shows the added part\./,
  );
  assert.ok(ui.types().includes('AdfRenderer'));
  assert.equal(ui.button('Create page'), undefined);
  const write = ui.button('Add to page');
  write.props.onClick();
  write.props.onClick();
  await settle();
  assert.deepEqual(ui.calls('update'), [
    {
      functionKey: 'update',
      payload: { mode: 'append', markup: 'h1. Title', digest, version: '7', warned: 'false' },
    },
  ]);
  assert.equal(ui.field('TextArea').props.isDisabled, true);
  gate.release(updatedAnswer());
  await settle();
  assert.deepEqual(ui.message(), {
    appearance: 'success',
    text: 'Added to "Runbooks".Reload the page to see it.',
  });
  assert.equal(ui.value('markup'), '');
  assert.equal(ui.field('RadioGroup').props.value, 'append');
  assert.equal(ui.calls('create').length, 0);
});

test('replace: says it replaces the content and the history keeps it; a warned preview sends warned', async () => {
  const ui = await open(
    resolver({
      previewUpdate: placed({ mode: 'replace', unpublished: true }),
      update: updatedAnswer('replace'),
    }),
  );
  await choose(ui, 'replace');
  await ui.type('markup', 'h1. Title');
  await ui.press('Preview');
  assert.match(
    ui.text(),
    /Replaces the content of "Runbooks" in space TEST\. The current version stays in the page history\./,
  );
  assert.match(
    ui.text(),
    /Someone has unpublished edits on this page\. Replacing its content can overwrite them\./,
  );
  await ui.press('Replace content');
  assert.equal(ui.calls('update')[0].payload.warned, 'true');
  assert.deepEqual(ui.message(), {
    appearance: 'success',
    text: 'Replaced the content of "Runbooks".Reload the page to see it.',
  });
});

test('changing where it goes, or the markup, takes the in-place preview away', async () => {
  const ui = await open(resolver({ previewUpdate: placed(), preview: previewed() }));
  await choose(ui, 'append');
  await ui.type('markup', 'h1. Title');
  await ui.press('Preview');
  assert.ok(ui.button('Add to page'));
  await choose(ui, 'replace');
  assert.equal(ui.button('Add to page'), undefined);
  assert.equal(ui.button('Replace content'), undefined);
  assert.ok(!ui.types().includes('AdfRenderer'));
  await ui.press('Preview');
  await ui.type('markup', 'h1. Other');
  assert.ok(!ui.types().includes('AdfRenderer'));
  assert.equal(ui.calls('update').length, 0);
  // In place needs no title; a new page still does.
  await choose(ui, 'new');
  await ui.press('Preview');
  assert.deepEqual(ui.message(), { appearance: 'error', text: 'Enter a title for the new page.' });
});

test('a page changed since the preview, or edits started since, clear the preview; other refusals keep it', async () => {
  for (const [error, clears] of [
    ['The page changed since your preview. Preview again.', true],
    ['Someone has started editing this page since your preview. Preview again.', true],
    ['The preview is out of date. Preview again.', true],
    ["You don't have permission to edit this page.", false],
  ]) {
    const ui = await open(resolver({ previewUpdate: placed(), update: { ok: false, error } }));
    await choose(ui, 'append');
    await ui.type('markup', 'h1. Title');
    await ui.press('Preview');
    await ui.press('Add to page');
    assert.deepEqual(ui.message(), { appearance: 'error', text: error });
    assert.equal(Boolean(ui.button('Add to page')), !clears, error);
    assert.equal(ui.calls('reconcileUpdate').length, 0, error);
    assert.equal(ui.calls('update').length, 1, error);
  }
});

test('an uncertain update is checked read-only, and Check again never writes', async () => {
  for (const [name, update] of [
    [
      'uncertain',
      { ok: true, value: { status: 'uncertain', mode: 'append', title: 'Runbooks', version: 7 } },
    ],
    ['the invoke fails', Error('Invocation timed out')],
  ]) {
    const checks = [
      { ok: true, value: { status: 'unchanged', mode: 'append', title: 'Runbooks' } },
      Error('Invocation timed out'),
      { ok: true, value: { status: 'changed', mode: 'append', title: 'Runbooks' } },
    ];
    const ui = await open(
      resolver({ previewUpdate: placed(), update, reconcileUpdate: () => checks.shift() }),
    );
    await choose(ui, 'append');
    await ui.type('markup', 'h1. Title');
    await ui.press('Preview');
    await ui.press('Add to page');
    // The outcome is unknown, so nothing offers to write it a second time.
    assert.equal(ui.button('Add to page'), undefined, name);
    assert.deepEqual(ui.calls('reconcileUpdate'), [
      { functionKey: 'reconcileUpdate', payload: { mode: 'append', version: '7', digest } },
    ]);
    assert.deepEqual(
      ui.message(),
      {
        appearance: 'warning',
        text: "The page hasn't changed so far. Check again, or look at the page history. To import again, close this dialog and open it again.Check again",
      },
      name,
    );
    await ui.press('Check again');
    assert.deepEqual(
      ui.message(),
      {
        appearance: 'warning',
        text: "We still can't tell whether the page was changed. Check again, or look at the page history. To import again, close this dialog and open it again.Check again",
      },
      name,
    );
    await ui.press('Check again');
    assert.deepEqual(
      ui.message(),
      {
        appearance: 'error',
        text: 'Someone else changed "Runbooks", so this import isn\'t in it. Preview again.',
      },
      name,
    );
    assert.equal(ui.button('Add to page'), undefined, name);
    assert.equal(ui.calls('update').length, 1, name);
    assert.equal(ui.calls('reconcileUpdate').length, 3, name);
  }
  const ui = await open(
    resolver({
      previewUpdate: placed({ mode: 'replace' }),
      update: Error('Invocation timed out'),
      reconcileUpdate: {
        ok: true,
        value: { status: 'updated', mode: 'replace', title: 'Runbooks' },
      },
    }),
  );
  await choose(ui, 'replace');
  await ui.type('markup', 'h1. Title');
  await ui.press('Preview');
  await ui.press('Replace content');
  assert.deepEqual(ui.message(), {
    appearance: 'success',
    text: 'Replaced the content of "Runbooks".Reload the page to see it.',
  });
});

test('the fields are locked while Check again runs, so nothing typed then is lost', async () => {
  const gate = deferred();
  const checks = [
    { ok: true, value: { status: 'unchanged', mode: 'append', title: 'Runbooks' } },
    () => gate.promise,
  ];
  const ui = await open(
    resolver({
      previewUpdate: placed(),
      update: Error('Invocation timed out'),
      reconcileUpdate: () => {
        const next = checks.shift();
        return typeof next === 'function' ? next() : next;
      },
    }),
  );
  await choose(ui, 'append');
  await ui.type('markup', 'h1. Title');
  await ui.press('Preview');
  await ui.press('Add to page');
  await ui.press('Check again');
  assert.equal(ui.field('TextArea').props.isDisabled, true);
  assert.equal(ui.field('RadioGroup').props.isDisabled, true);
  gate.release({ ok: true, value: { status: 'unchanged', title: 'Runbooks' } });
  await settle();
  // Still open: the fields stay locked until a check settles it.
  assert.equal(ui.field('TextArea').props.isDisabled, true);
  assert.equal(ui.field('RadioGroup').props.isDisabled, true);
});

test('while an update is unconfirmed, Preview, typing and the choice can’t bring a write back', async () => {
  const ui = await open(
    resolver({
      previewUpdate: placed(),
      update: Error('Invocation timed out'),
      reconcileUpdate: { ok: true, value: { status: 'unchanged', title: 'Runbooks' } },
    }),
  );
  await choose(ui, 'append');
  await ui.type('markup', 'h1. Title');
  await ui.press('Preview');
  await ui.press('Add to page');
  const unsettled = /^The page hasn't changed so far\./;
  assert.match(ui.message().text, unsettled);
  assert.equal(ui.button('Preview').props.isDisabled, true);
  assert.equal(ui.field('TextArea').props.isDisabled, true);
  assert.equal(ui.field('RadioGroup').props.isDisabled, true);
  // Pressed or typed anyway (a disabled control's handler still exists in the tree).
  await ui.press('Preview');
  await ui.type('markup', 'h1. Title ');
  ui.field('RadioGroup').props.onChange({ target: { value: 'replace' } });
  await settle();
  assert.equal(ui.calls('previewUpdate').length, 1);
  assert.match(ui.message().text, unsettled);
  assert.ok(ui.button('Check again'));
  assert.equal(ui.button('Add to page'), undefined);
  assert.equal(ui.calls('update').length, 1);
});

test('a key, a choice or Preview from before the write button was pressed can’t unlock an unconfirmed update', async () => {
  for (const [name, late] of [
    ['key', (held) => held.typed({ target: { value: 'h1. Title!' } })],
    ['choice', (held) => held.chosen({ target: { value: 'replace' } })],
    ['Preview', (held) => held.preview()],
  ]) {
    const ui = await open(
      resolver({
        previewUpdate: placed(),
        update: Error('Invocation timed out'),
        reconcileUpdate: { ok: true, value: { status: 'unchanged', title: 'Runbooks' } },
      }),
    );
    await choose(ui, 'append');
    await ui.type('markup', 'h1. Title');
    await ui.press('Preview');
    const held = {
      typed: ui.field('TextArea').props.onChange,
      chosen: ui.field('RadioGroup').props.onChange,
      preview: ui.button('Preview').props.onClick,
    };
    await ui.press('Add to page');
    assert.ok(ui.button('Check again'), name);
    late(held);
    await settle();
    assert.ok(ui.button('Check again'), `${name}: the check stays`);
    assert.equal(ui.button('Preview').props.isDisabled, true, name);
    assert.equal(ui.calls('previewUpdate').length, 1, name);
    assert.equal(ui.calls('update').length, 1, name);
  }
});

test('the write button stays, loading, while an uncertain update is checked', async () => {
  const gate = deferred();
  const ui = await open(
    resolver({
      previewUpdate: placed(),
      update: Error('Invocation timed out'),
      reconcileUpdate: () => gate.promise,
    }),
  );
  await choose(ui, 'append');
  await ui.type('markup', 'h1. Title');
  await ui.press('Preview');
  await ui.press('Add to page');
  assert.equal(ui.button('Add to page')?.props.isLoading, true);
  gate.release({ ok: true, value: { status: 'unchanged', title: 'Runbooks' } });
  await settle();
  assert.equal(ui.button('Add to page'), undefined);
});

// The fields on a slow page: each key's render reaches it one key late (support/host-field.mjs).
test('a title and markup typed faster than the page renders keep every letter, and Create page sends them', async () => {
  const ui = await open(resolver({ preview: previewed(), create: created }));
  await ui.host.title.type('Nightly report');
  ui.host.title.settle();
  assert.equal(ui.value('title'), 'Nightly report');
  await ui.host.markup.type('h2. Notes\n* one');
  ui.host.markup.settle();
  assert.equal(ui.value('markup'), 'h2. Notes\n* one');
  assert.equal(ui.value('title'), 'Nightly report');
  await ui.press('Preview');
  await ui.press('Create page');
  const sent = { title: 'Nightly report', markup: 'h2. Notes\n* one' };
  assert.deepEqual(
    ui.invokes.map((call) => call.payload),
    [sent, { ...sent, digest }],
  );
});

test('Preview pressed before the last key is rendered sends what the fields show', async () => {
  const ui = await open(resolver({ preview: previewed(), previewUpdate: placed() }));
  await ui.fill('Repor', 'h1. Titl');
  const press = ui.button('Preview').props.onClick;
  ui.host.title.enter('Report');
  ui.host.markup.enter('h1. Title');
  press();
  await settle();
  assert.deepEqual(ui.invokes, [
    { functionKey: 'preview', payload: { title: 'Report', markup: 'h1. Title' } },
  ]);
  // The same for a choice not rendered yet, and in place.
  const again = ui.button('Preview').props.onClick;
  ui.field('RadioGroup').props.onChange({ target: { value: 'append' } });
  ui.host.markup.enter('h1. Titles');
  again();
  await settle();
  assert.deepEqual(ui.invokes.slice(1), [
    { functionKey: 'previewUpdate', payload: { mode: 'append', markup: 'h1. Titles' } },
  ]);
  assert.ok(ui.button('Add to page'));
  // Nor does it ask for the title of a new page that is no longer the choice.
  const untitled = await open(resolver({ previewUpdate: placed() }));
  await untitled.type('markup', 'h1. Title');
  const early = untitled.button('Preview').props.onClick;
  untitled.field('RadioGroup').props.onChange({ target: { value: 'append' } });
  early();
  await settle();
  assert.equal(untitled.message(), null);
  assert.equal(untitled.calls('previewUpdate').length, 1);
});

test('a write button pressed after an edit, before the edit is rendered, writes nothing', async () => {
  for (const [where, label, edit] of [
    ['new', 'Create page', (ui) => ui.host.title.enter('Imported!')],
    ['new', 'Create page', (ui) => ui.host.markup.enter('h1. Title!')],
    [
      'new',
      'Create page',
      (ui) => ui.field('RadioGroup').props.onChange({ target: { value: 'append' } }),
    ],
    ['append', 'Add to page', (ui) => ui.host.markup.enter('h1. Title!')],
    ['replace', 'Replace content', (ui) => ui.host.markup.enter('h1. Title!')],
  ]) {
    const ui = await open(
      resolver({
        preview: previewed(),
        previewUpdate: placed({ mode: where }),
        create: created,
        update: updatedAnswer(where),
      }),
    );
    await ui.fill();
    if (where !== 'new') await choose(ui, where);
    await ui.press('Preview');
    const press = ui.button(label).props.onClick;
    edit(ui);
    press();
    await settle();
    assert.equal(ui.calls('create').length + ui.calls('update').length, 0, label);
    assert.equal(ui.button(label), undefined, label);
    assert.ok(!ui.types().includes('AdfRenderer'), label);
  }
});

test('the title comes back when a new page is chosen again, and after an import in place', async () => {
  const ui = await open(resolver({ previewUpdate: placed(), update: updatedAnswer() }));
  await ui.fill('Kept', 'h1. Title');
  await choose(ui, 'append');
  assert.equal(ui.value('title'), null);
  assert.equal(ui.value('markup'), 'h1. Title');
  await choose(ui, 'new');
  assert.equal(ui.value('title'), 'Kept');
  await choose(ui, 'append');
  await ui.press('Preview');
  await ui.press('Add to page');
  assert.equal(ui.value('markup'), '');
  await choose(ui, 'new');
  assert.equal(ui.value('title'), 'Kept');
  // What was sent is gone for the next import too, not only from view.
  await ui.press('Preview');
  assert.deepEqual(ui.message(), { appearance: 'error', text: 'Paste the wiki markup to import.' });
});

test('after a create both fields start empty, and a late key from the old ones changes nothing', async () => {
  const ui = await open(resolver({ preview: previewed(), create: created }));
  await ui.fill();
  const late = [ui.field('Textfield').props.onChange, ui.field('TextArea').props.onChange];
  await ui.press('Preview');
  await ui.press('Create page');
  for (const onChange of late) onChange({ target: { value: 'left over' } });
  await settle();
  assert.equal(ui.value('title'), '');
  assert.equal(ui.value('markup'), '');
  assert.equal(ui.message()?.appearance, 'success');
  await ui.press('Preview');
  assert.deepEqual(ui.message(), { appearance: 'error', text: 'Enter a title for the new page.' });
  await ui.type('title', 'Next');
  await ui.press('Preview');
  assert.deepEqual(ui.message(), { appearance: 'error', text: 'Paste the wiki markup to import.' });
});

test('a key that lands in the locked markup of an unconfirmed update is sent by the next preview', async () => {
  const checks = ['unchanged', 'changed'];
  const ui = await open(
    resolver({
      previewUpdate: placed(),
      update: Error('Invocation timed out'),
      reconcileUpdate: () => ({ ok: true, value: { status: checks.shift(), title: 'Runbooks' } }),
    }),
  );
  await choose(ui, 'append');
  await ui.type('markup', 'h1. Title');
  await ui.press('Preview');
  await ui.press('Add to page');
  await ui.type('markup', 'h1. Titles');
  assert.ok(ui.button('Check again'));
  await ui.press('Check again');
  await ui.press('Preview');
  assert.equal(ui.value('markup'), 'h1. Titles');
  assert.equal(ui.calls('previewUpdate')[1].payload.markup, 'h1. Titles');
  assert.equal(ui.calls('update').length, 1);
});

test('the markup never crosses the bridge back to its field', async () => {
  const ui = await open(resolver({ preview: previewed() }));
  await ui.fill('Imported', 'x'.repeat(400 * 1024));
  await ui.press('Preview');
  assert.ok(ui.button('Create page'));
  const rendered = JSON.stringify(ui.all()[0]);
  assert.ok(rendered.length < 100 * 1024, `${rendered.length} characters rendered`);
});

test('where it goes and the unpublished-edits warning come before the write button', async () => {
  for (const [mode, label, warning] of [
    ['append', 'Add to page', 'Adding to it can overwrite them.'],
    ['replace', 'Replace content', 'Replacing its content can overwrite them.'],
  ]) {
    const ui = await open(resolver({ previewUpdate: placed({ mode, unpublished: true }) }));
    await choose(ui, mode);
    await ui.type('markup', 'h1. Title');
    await ui.press('Preview');
    const nodes = ui.all();
    const button = nodes.indexOf(ui.button(label));
    const said = (text) =>
      nodes.findIndex((node) => node.type === 'String' && node.props.text.includes(text));
    assert.ok(said(`Someone has unpublished edits on this page. ${warning}`) >= 0, mode);
    assert.ok(said(`Someone has unpublished edits on this page. ${warning}`) < button, mode);
    assert.ok(said('in space') >= 0 && said('in space') < button, mode);
  }
});
