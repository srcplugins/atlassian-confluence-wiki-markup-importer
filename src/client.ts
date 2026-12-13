// Readers for resolver responses: the UI renders only values of the expected shape.
import type { AdfRenderer } from '@forge/react';
import { isRecord, isText, unwrapResponse } from './shared/response.mjs';

type Doc = Parameters<typeof AdfRenderer>[0]['document'];
type ReportKind = 'macro' | 'attachment' | 'username' | 'unsupported' | 'more';
/** The most report items a preview carries; the resolver's last says how many more. */
export const reportLimit = 1000;
export interface ReportItem {
  kind: ReportKind;
  name: string;
  count: number;
}
export interface Preview {
  title: string;
  parent: string;
  spaceKey: string;
  adf: Doc;
  report: ReportItem[];
  digest: string;
}
export interface PageLink {
  title: string;
  url: string | null;
}
export type CreateResult =
  ({ status: 'created' } & PageLink) | { status: 'uncertain'; title: string };
export type ReconcileResult =
  ({ status: 'created' } & PageLink) | { status: 'taken' | 'absent'; title: string };

const isFilled = (value: unknown, max: number): value is string =>
  isText(value, max) && value.trim() !== '';
const kinds = new Set(['macro', 'attachment', 'username', 'unsupported', 'more']);
const isDoc = (value: unknown): value is Doc =>
  isRecord(value) && value.type === 'doc' && value.version === 1 && Array.isArray(value.content);
const isUrl = (value: unknown): value is string | null =>
  value === null || (isText(value, 2000) && /^https:\/\/[^\s]+$/.test(value));
const invalid = () => Error('Invalid response');

function reportOf(value: unknown): ReportItem[] {
  if (!Array.isArray(value) || value.length > reportLimit) throw invalid();
  return value.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.kind !== 'string' ||
      !kinds.has(item.kind) ||
      !isFilled(item.name, 255) ||
      !Number.isSafeInteger(item.count) ||
      (item.count as number) < 1
    )
      throw invalid();
    return { kind: item.kind as ReportKind, name: item.name, count: item.count as number };
  });
}

/** The page the `preview` resolver converted. A malformed envelope or value throws. */
export function readPreview(response: unknown): Preview {
  const value = unwrapResponse(response);
  if (
    !isRecord(value) ||
    !isFilled(value.title, 255) ||
    !isFilled(value.parent, 255) ||
    !isFilled(value.spaceKey, 255) ||
    !isDoc(value.adf) ||
    !isText(value.digest, 64) ||
    !/^[0-9a-f]{64}$/.test(value.digest)
  )
    throw invalid();
  return {
    title: value.title,
    parent: value.parent,
    spaceKey: value.spaceKey,
    adf: value.adf,
    report: reportOf(value.report),
    digest: value.digest,
  };
}

function link(value: Record<string, unknown>): PageLink {
  if (!isFilled(value.title, 255) || !isUrl(value.url)) throw invalid();
  return { title: value.title, url: value.url };
}

/** What `create` answered: the new page, or that it couldn't tell. */
export function readCreate(response: unknown): CreateResult {
  const value = unwrapResponse(response);
  if (!isRecord(value)) throw invalid();
  if (value.status === 'created') return { status: 'created', ...link(value) };
  if (value.status === 'uncertain' && isFilled(value.title, 255))
    return { status: 'uncertain', title: value.title };
  throw invalid();
}

/** What `reconcile` found: the page this import made, another page with the title, or none. */
export function readReconcile(response: unknown): ReconcileResult {
  const value = unwrapResponse(response);
  if (!isRecord(value)) throw invalid();
  if (value.status === 'created') return { status: 'created', ...link(value) };
  if ((value.status === 'taken' || value.status === 'absent') && isFilled(value.title, 255))
    return { status: value.status, title: value.title };
  throw invalid();
}

/** Where the markup goes on the page the dialog opened from. */
export type InPlaceMode = 'append' | 'replace';
const isMode = (value: unknown): value is InPlaceMode => value === 'append' || value === 'replace';
export interface InPlacePreview {
  mode: InPlaceMode;
  /** The page's own title. */
  title: string;
  spaceKey: string;
  /** The converted markup only; the rest of the page is the page itself. */
  adf: Doc;
  report: ReportItem[];
  digest: string;
  /** The version the preview read, which the write must still find. */
  version: number;
  /** Whether the page's draft held edits nobody had published. */
  unpublished: boolean;
}
export type UpdateResult =
  | { status: 'updated'; mode: InPlaceMode; title: string }
  | { status: 'uncertain'; mode: InPlaceMode; version: number };
export type ReconcileUpdateResult = { status: 'updated' | 'changed' | 'unchanged'; title: string };
const isVersion = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

/** The page the `previewUpdate` resolver put the markup in. A malformed answer throws. */
export function readPreviewUpdate(response: unknown): InPlacePreview {
  const value = unwrapResponse(response);
  if (
    !isRecord(value) ||
    !isMode(value.mode) ||
    !isFilled(value.title, 255) ||
    !isFilled(value.spaceKey, 255) ||
    !isDoc(value.adf) ||
    !isText(value.digest, 64) ||
    !/^[0-9a-f]{64}$/.test(value.digest) ||
    !isVersion(value.version) ||
    typeof value.unpublished !== 'boolean'
  )
    throw invalid();
  return {
    mode: value.mode,
    title: value.title,
    spaceKey: value.spaceKey,
    adf: value.adf,
    report: reportOf(value.report),
    digest: value.digest,
    version: value.version,
    unpublished: value.unpublished,
  };
}

/** What `update` answered: the page changed, or that it couldn't tell. */
export function readUpdate(response: unknown): UpdateResult {
  const value = unwrapResponse(response);
  if (!isRecord(value) || !isMode(value.mode)) throw invalid();
  if (value.status === 'updated' && isFilled(value.title, 255))
    return { status: 'updated', mode: value.mode, title: value.title };
  if (value.status === 'uncertain' && isVersion(value.version))
    return { status: 'uncertain', mode: value.mode, version: value.version };
  throw invalid();
}

/** What `reconcileUpdate` found: this import's version, another write's, or no change. */
export function readReconcileUpdate(response: unknown): ReconcileUpdateResult {
  const value = unwrapResponse(response);
  if (
    !isRecord(value) ||
    !isFilled(value.title, 255) ||
    (value.status !== 'updated' && value.status !== 'changed' && value.status !== 'unchanged')
  )
    throw invalid();
  return { status: value.status, title: value.title };
}
