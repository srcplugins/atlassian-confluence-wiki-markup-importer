import React, { useRef, useState } from 'react';
import ForgeReconciler, {
  AdfRenderer,
  Box,
  Heading,
  Inline,
  Label,
  Link,
  List,
  ListItem,
  LoadingButton,
  RadioGroup,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  Textfield,
  useProductContext,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { PublicResponseError, isRecord } from './shared/response.mjs';
import {
  readCreate,
  readPreview,
  readPreviewUpdate,
  readReconcile,
  readReconcileUpdate,
  readUpdate,
  type InPlaceMode,
  type InPlacePreview,
  type PageLink,
  type Preview,
  type ReportItem,
} from './client';

// The same limits the resolver enforces, checked here first so an oversized paste costs no call.
const markupLimit = 400 * 1024;
const titleLimit = 255;

/** Where the markup goes: a new child page, or the page the dialog opened from. */
type Where = 'new' | InPlaceMode;
const choices: { value: Where; label: string }[] = [
  { value: 'new', label: 'New child page' },
  { value: 'append', label: 'Add to the end of this page' },
  { value: 'replace', label: "Replace this page's content" },
];
/**
 * From the space overview, replacing would rewrite the space's home page, which no hosted journey
 * covers yet (owner, 2026-12-02): not offered there; the resolver refuses it too.
 */
const overviewChoices = choices.filter((choice) => choice.value !== 'replace');
const writeLabel: Record<Where, string> = {
  new: 'Create page',
  append: 'Add to page',
  replace: 'Replace content',
};

type Notice =
  | { kind: 'created'; page: PageLink }
  | { kind: 'updated'; mode: InPlaceMode; title: string }
  | { kind: 'error' | 'warning' | 'information'; text: string }
  // After an uncertain create or update, not confirmed yet: offers a read-only check again.
  | { kind: 'unconfirmed'; text: string; title: string }
  | { kind: 'unconfirmedUpdate'; text: string; mode: InPlaceMode; version: number; digest: string };
type Unconfirmed = Extract<Notice, { kind: 'unconfirmed' | 'unconfirmedUpdate' }>;

const previewBox = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.small',
  padding: 'space.200',
  // A wide table would run past the dialog and be clipped; scroll it inside the box instead.
  overflowX: 'auto',
});

/**
 * Opened on a page, as Forge describes where the dialog was opened. On a space's overview Forge
 * says `space`, with the home page as the content.
 */
function isPage(context: ReturnType<typeof useProductContext>) {
  const content = contentOf(context);
  return (
    (content.type === 'page' || content.type === 'space') &&
    (content.subtype === undefined || content.subtype === null)
  );
}
function contentOf(context: ReturnType<typeof useProductContext>) {
  const extension: unknown = context?.extension;
  return isRecord(extension) && isRecord(extension.content) ? extension.content : {};
}

/**
 * What the preview shows for a Confluence macro, which only the page itself can render: its name,
 * as text, in a paragraph or inline as the macro was.
 */
const placeholder = (node: { type: string; attrs?: Record<string, unknown> }) => {
  const key: unknown = node.attrs?.extensionKey;
  const name = typeof key === 'string' && /^[\w-]{1,64}$/.test(key) ? key : node.type;
  const text = {
    type: 'text',
    text: `[${name} macro: shown on the page]`,
    marks: [{ type: 'em' }],
  };
  return node.type === 'inlineExtension' ? text : { type: 'paragraph', content: [text] };
};

function reportLine(item: ReportItem) {
  const times = item.count > 1 ? ` (${item.count} times)` : '';
  // A macro with a body has two tags, each counted.
  if (item.kind === 'macro')
    return `Macro {${item.name}} kept as text${item.count > 1 ? ` (${item.count} tags)` : ''}.`;
  if (item.kind === 'attachment')
    return `Attachment "${item.name}" shown as a placeholder${times}: attachments aren't imported.`;
  if (item.kind === 'more') return `And ${item.count} more.`;
  if (item.kind === 'username')
    return `User name @${item.name} kept as text${times}: Confluence Cloud mentions need an account ID.`;
  return `Content Confluence couldn't convert, kept as text${times}.`;
}

function Report({ report }: { report: ReportItem[] }) {
  if (!report.length) return <Text>Everything converted.</Text>;
  return (
    <Stack space="space.050">
      <Text weight="bold">Not converted as written</Text>
      <List type="unordered">
        {report.map((item) => (
          <ListItem key={`${item.kind}:${item.name}`}>{reportLine(item)}</ListItem>
        ))}
      </List>
    </Stack>
  );
}

function NoticeMessage({
  notice,
  checking,
  onCheck,
}: {
  notice: Notice;
  checking: boolean;
  onCheck: (notice: Unconfirmed) => void;
}) {
  if (notice.kind === 'unconfirmed' || notice.kind === 'unconfirmedUpdate')
    return (
      <SectionMessage appearance="warning">
        <Stack space="space.100">
          <Text>{notice.text}</Text>
          <Inline>
            <LoadingButton isLoading={checking} onClick={() => onCheck(notice)}>
              Check again
            </LoadingButton>
          </Inline>
        </Stack>
      </SectionMessage>
    );
  if (notice.kind === 'updated')
    return (
      <SectionMessage
        appearance="success"
        title={
          notice.mode === 'append'
            ? `Added to "${notice.title}".`
            : `Replaced the content of "${notice.title}".`
        }
      >
        <Text>Reload the page to see it.</Text>
      </SectionMessage>
    );
  if (notice.kind === 'created')
    return (
      <SectionMessage appearance="success" title={`Created "${notice.page.title}".`}>
        {notice.page.url ? (
          <Link href={notice.page.url} openNewTab>
            Open the new page
          </Link>
        ) : (
          <Text>Find it under this page in the page tree.</Text>
        )}
      </SectionMessage>
    );
  return (
    <SectionMessage appearance={notice.kind}>
      <Text>{notice.text}</Text>
    </SectionMessage>
  );
}

// A refusal carries its own guidance; anything else is a lost connection.
const failure = (error: unknown, fallback: string) =>
  error instanceof PublicResponseError ? error.message : fallback;

function App() {
  const context = useProductContext();
  const [where, setWhere] = useState<Where>('new');
  // The text a title field starts with, when it is shown again.
  const [startTitle, setStartTitle] = useState('');
  // New each time an import empties the fields: only new fields show other text than was typed.
  const [form, setForm] = useState(0);
  // What the page shows. A press can come before the last key's render reaches the page, whose
  // buttons then still hold the render before it: Preview and the write buttons read this.
  const onPage = useRef({ form: 0, where: 'new' as Where, title: '', markup: '' });
  const [preview, setPreview] = useState<Preview | null>(null);
  // The in-place preview; only one of the two is ever set.
  const [placed, setPlaced] = useState<InPlacePreview | null>(null);
  // Whichever of the two still stands; null from the edit on, before its render reaches the page.
  const standing = useRef<Preview | InPlacePreview | null>(null);
  const [busy, setBusy] = useState<'preview' | 'create' | 'check' | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  // Requests in flight; a loading button still accepts clicks.
  const running = useRef(false);
  // Only the latest edit's preview may show.
  const edits = useRef(0);
  // From an update nobody could confirm until a check settles it. Its render locks the form, but a
  // key or press on its way to the app comes before that, through the render before it.
  const unsettled = useRef(false);

  // Until Forge says where the dialog is, neither the form nor the refusal.
  if (context === undefined) return <Spinner label="Loading" />;
  if (!isPage(context))
    return (
      <SectionMessage appearance="information">
        <Text>Wiki markup import works from pages.</Text>
      </SectionMessage>
    );

  // After an uncertain update, until a check settles it: only the check, nothing that could lead
  // to a second write of the same markup.
  const pending = notice?.kind === 'unconfirmedUpdate';
  // Locked while a write or its check runs (their answer can clear the form), and while pending.
  const locked = busy === 'create' || busy === 'check' || pending;
  const shown = preview ?? placed;

  const dropPreview = () => {
    standing.current = null;
    setPreview(null);
    setPlaced(null);
  };
  const edited = () => {
    edits.current++;
    dropPreview();
    setNotice(null);
  };
  const choose = (next: Where) => {
    if (unsettled.current) return;
    onPage.current.where = next;
    setWhere(next);
    edited();
  };
  const typed = (field: 'title' | 'markup', text: string) => {
    // A key from a field an import has since emptied changes nothing.
    if (form !== onPage.current.form) return;
    onPage.current[field] = text;
    if (field === 'title') setStartTitle(text);
    if (!unsettled.current) edited();
  };
  /** Starts the markup field again, empty, and with `titleToo` the title. */
  const empty = (titleToo: boolean) => {
    onPage.current.markup = '';
    if (titleToo) {
      onPage.current.title = '';
      setStartTitle('');
    }
    setForm(++onPage.current.form);
  };

  function local() {
    const { where: to, title, markup } = onPage.current;
    if (to === 'new' && !title.trim()) return 'Enter a title for the new page.';
    if (to === 'new' && title.trim().length > titleLimit)
      return `The title is longer than ${titleLimit} characters.`;
    if (!markup.trim()) return 'Paste the wiki markup to import.';
    if (new TextEncoder().encode(markup).length > markupLimit)
      return 'The markup is larger than 400 KB. Split it into several pages.';
    return null;
  }

  async function runPreview() {
    if (running.current || unsettled.current) return;
    const refused = local();
    if (refused) {
      setNotice({ kind: 'error', text: refused });
      return;
    }
    running.current = true;
    const started = edits.current;
    const { where: to, title, markup } = onPage.current;
    setBusy('preview');
    setNotice(null);
    try {
      if (to === 'new') {
        const result = readPreview(await invoke<unknown>('preview', { markup, title }));
        if (started === edits.current) {
          standing.current = result;
          setPreview(result);
        }
      } else {
        const result = readPreviewUpdate(
          await invoke<unknown>('previewUpdate', { mode: to, markup }),
        );
        if (started === edits.current) {
          standing.current = result;
          setPlaced(result);
        }
      }
    } catch (error) {
      if (started === edits.current)
        setNotice({
          kind: 'error',
          text: failure(error, "The markup couldn't be converted. Try again."),
        });
    } finally {
      running.current = false;
      setBusy(null);
    }
  }

  function created(page: PageLink) {
    edits.current++;
    setNotice({ kind: 'created', page });
    dropPreview();
    empty(true);
  }

  /**
   * After an uncertain create: a read-only check, never a second create. A page not listed yet may
   * still have been created, so that is never reported as "not created".
   */
  async function reconcile(pageTitle: string) {
    try {
      const found = readReconcile(await invoke<unknown>('reconcile', { title: pageTitle }));
      if (found.status === 'created') created(found);
      else if (found.status === 'taken')
        setNotice({
          kind: 'error',
          text: `A page titled "${pageTitle}" already exists in this space.`,
        });
      else
        setNotice({
          kind: 'unconfirmed',
          title: pageTitle,
          text: "Confluence doesn't list the page yet; a new page can take a few seconds to appear. Check again, or look in the page tree, before creating it again.",
        });
    } catch {
      setNotice({
        kind: 'unconfirmed',
        title: pageTitle,
        text: "We still can't tell whether the page was created. Check again, or look in the page tree, before creating it again.",
      });
    }
  }

  function updated(mode: InPlaceMode, pageTitle: string) {
    edits.current++;
    setNotice({ kind: 'updated', mode, title: pageTitle });
    dropPreview();
    empty(false);
  }

  /**
   * After an uncertain update: a read-only check of the page's history, never a second write.
   * Resolves true while the outcome is still open.
   */
  async function reconcileUpdate(mode: InPlaceMode, version: number, digest: string) {
    const unsure = (text: string) => {
      unsettled.current = true;
      setNotice({ kind: 'unconfirmedUpdate', mode, version, digest, text });
      return true;
    };
    try {
      const found = readReconcileUpdate(
        await invoke<unknown>('reconcileUpdate', { mode, version: String(version), digest }),
      );
      unsettled.current = false;
      if (found.status === 'updated') {
        updated(mode, found.title);
        return false;
      }
      if (found.status === 'changed') {
        // This import isn't in the page: a new preview is needed.
        dropPreview();
        setNotice({
          kind: 'error',
          text: `Someone else changed "${found.title}", so this import isn't in it. Preview again.`,
        });
        return false;
      }
      return unsure(
        "The page hasn't changed so far. Check again, or look at the page history. To import again, close this dialog and open it again.",
      );
    } catch {
      return unsure(
        "We still can't tell whether the page was changed. Check again, or look at the page history. To import again, close this dialog and open it again.",
      );
    }
  }

  async function checkAgain(open: Unconfirmed) {
    if (running.current) return;
    running.current = true;
    setBusy('check');
    try {
      if (open.kind === 'unconfirmed') await reconcile(open.title);
      else await reconcileUpdate(open.mode, open.version, open.digest);
    } finally {
      running.current = false;
      setBusy(null);
    }
  }

  async function runCreate(previewed: Preview) {
    const { title, markup } = onPage.current;
    running.current = true;
    setBusy('create');
    setNotice(null);
    try {
      let result;
      try {
        result = readCreate(
          await invoke<unknown>('create', { markup, title, digest: previewed.digest }),
        );
      } catch (error) {
        // A refusal: nothing was created. Anything else may have created the page.
        if (error instanceof PublicResponseError) {
          setNotice({ kind: 'error', text: error.message });
          if (error.message.startsWith('The preview is out of date')) dropPreview();
          return;
        }
        result = { status: 'uncertain', title: previewed.title } as const;
      }
      if (result.status === 'created') created(result);
      else {
        setNotice({
          kind: 'information',
          text: "We couldn't confirm whether the page was created. Checking…",
        });
        await reconcile(result.title);
      }
    } finally {
      running.current = false;
      setBusy(null);
    }
  }

  /** The in-place write, once; a refusal changed nothing, anything else is read back. */
  async function runUpdate(previewed: InPlacePreview) {
    let result;
    try {
      result = readUpdate(
        await invoke<unknown>('update', {
          mode: previewed.mode,
          markup: onPage.current.markup,
          digest: previewed.digest,
          version: String(previewed.version),
          warned: String(previewed.unpublished),
        }),
      );
    } catch (error) {
      if (error instanceof PublicResponseError) {
        setNotice({ kind: 'error', text: error.message });
        if (
          /^(The preview is out of date|The page changed|Someone has started)/.test(error.message)
        )
          dropPreview();
        return;
      }
      // Anything but a refusal may have changed the page.
      const { mode, version } = previewed;
      result = { status: 'uncertain', mode, version } as const;
    }
    if (result.status === 'updated') updated(result.mode, result.title);
    else {
      setNotice({
        kind: 'information',
        text: "We couldn't confirm whether the page was changed. Checking…",
      });
      // The pressed button stays, loading, through the check. If the outcome is still open, only
      // the read-only check is offered from then on.
      if (await reconcileUpdate(result.mode, result.version, previewed.digest)) dropPreview();
    }
  }

  async function runWrite() {
    // Only for the preview the button was shown with, while it stands: a press that comes after an
    // edit, but before the edit's render, writes nothing.
    if (running.current || unsettled.current || !shown || shown !== standing.current) return;
    if (placed) {
      running.current = true;
      setBusy('create');
      setNotice(null);
      try {
        await runUpdate(placed);
      } finally {
        running.current = false;
        setBusy(null);
      }
      return;
    }
    if (preview) await runCreate(preview);
  }

  return (
    <Stack space="space.200">
      {notice ? (
        <NoticeMessage
          notice={notice}
          checking={busy === 'check'}
          onCheck={(open) => void checkAgain(open)}
        />
      ) : null}
      <Stack space="space.050">
        <Text weight="bold">Where should it go?</Text>
        {/* UI Kit passes neither aria-label nor aria-labelledby to the group (measured for
            Suggested Edits), so the question stands just before it. */}
        {/* eslint-disable-next-line forge-local/ui-kit-label -- UI Kit drops the group's name. */}
        <RadioGroup
          name="wiki-markup-where"
          value={where}
          options={contentOf(context).type === 'space' ? overviewChoices : choices}
          isDisabled={locked}
          onChange={(event) => choose(event.target.value as Where)}
        />
      </Stack>
      {where === 'new' ? (
        <Stack space="space.050">
          <Label labelFor="wiki-markup-title">Title of the new page</Label>
          {/*
            Neither field has a `value`: UI Kit puts one that does back to its last rendered text
            after each key, until the next render crosses the bridge, so a key pressed meanwhile
            would lose letters. `defaultValue` is only the text the field starts with.
          */}
          <Textfield
            key={form}
            id="wiki-markup-title"
            defaultValue={startTitle}
            isDisabled={locked}
            onChange={(event) => typed('title', event.target.value)}
          />
        </Stack>
      ) : null}
      <Stack space="space.050">
        <Label labelFor="wiki-markup-text">Wiki markup</Label>
        {/* A markup field always starts empty: the markup never crosses the bridge back to it. */}
        <TextArea
          key={form}
          id="wiki-markup-text"
          isDisabled={locked}
          minimumRows={10}
          resize="vertical"
          isMonospaced
          onChange={(event) => typed('markup', event.target.value)}
        />
      </Stack>
      {/* Where it goes and the unpublished-edits warning come before the write button, so a
          keyboard or screen reader user meets them first. */}
      {preview ? (
        <Text>
          New page "{preview.title}" under "{preview.parent}" in space {preview.spaceKey}.
        </Text>
      ) : placed?.mode === 'append' ? (
        <Text>
          Adds to the end of "{placed.title}" in space {placed.spaceKey}, after the current content.
          The preview shows the added part.
        </Text>
      ) : placed ? (
        <Text>
          Replaces the content of "{placed.title}" in space {placed.spaceKey}. The current version
          stays in the page history.
        </Text>
      ) : null}
      {placed?.unpublished ? (
        <SectionMessage appearance="warning">
          <Text>
            {placed.mode === 'append'
              ? 'Someone has unpublished edits on this page. Adding to it can overwrite them.'
              : 'Someone has unpublished edits on this page. Replacing its content can overwrite them.'}
          </Text>
        </SectionMessage>
      ) : null}
      <Inline space="space.100">
        {/* Loading, not disabled, while it runs, so the pressed button keeps keyboard focus. */}
        <LoadingButton
          appearance={shown ? 'default' : 'primary'}
          isLoading={busy === 'preview'}
          isDisabled={locked}
          onClick={() => void runPreview()}
        >
          Preview
        </LoadingButton>
        {shown ? (
          <LoadingButton
            appearance={placed?.mode === 'replace' ? 'warning' : 'primary'}
            isLoading={busy === 'create'}
            isDisabled={busy === 'preview' || busy === 'check' || pending}
            onClick={() => void runWrite()}
          >
            {writeLabel[placed ? placed.mode : 'new']}
          </LoadingButton>
        ) : null}
      </Inline>
      {shown ? (
        <Stack space="space.150">
          <Report report={shown.report} />
          <Heading as="h3">Preview</Heading>
          <Box xcss={previewBox}>
            <AdfRenderer document={shown.adf} replaceUnsupportedNode={placeholder} />
          </Box>
        </Stack>
      ) : null}
    </Stack>
  );
}
ForgeReconciler.render(<App />);
