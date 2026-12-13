// Whether a page has unpublished edits: its shared editor draft compared with its published body.
// The comparison is Suggested Edits' (its spec, Verified APIs: measured on development), which a
// factory issue proposes to share.
import { isRecord } from './shared/response.mjs';

/**
 * A copy of an ADF value without what Confluence adds or drops when it saves a body: a table's
 * `__autoSize`, a macro's `_parentId` parameter, a `layout` of "default" (the same as none) and
 * attributes those leave empty; keys and a node's marks in a fixed order; adjacent text nodes with
 * the same marks joined. Measured here too: a page written through REST and never opened in the
 * editor has a draft that differs from its published body by exactly these.
 */
function canonical(value: unknown, name = ''): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => canonical(v));
    if (name === 'marks') return items.map((m) => JSON.stringify(m)).sort();
    const out: unknown[] = [];
    for (const item of items) {
      const last = out[out.length - 1];
      if (
        isRecord(item) &&
        isRecord(last) &&
        item.type === 'text' &&
        last.type === 'text' &&
        typeof item.text === 'string' &&
        typeof last.text === 'string' &&
        JSON.stringify(item.marks ?? []) === JSON.stringify(last.marks ?? [])
      )
        out[out.length - 1] = { ...last, text: last.text + item.text };
      else out.push(item);
    }
    return out;
  }
  if (!isRecord(value)) return value;
  // No prototype: a key named `__proto__` (an own key after JSON.parse) is kept and compared.
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const field of Object.keys(value).sort()) {
    const v = value[field];
    if (field === '__autoSize' || field === '_parentId' || (field === 'layout' && v === 'default'))
      continue;
    const c = canonical(v, field);
    if (field === 'attrs' && isRecord(c) && !Object.keys(c).length) continue;
    out[field] = c;
  }
  return out;
}

function parseDoc(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) && value.type === 'doc' && Array.isArray(value.content) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Whether two ADF bodies hold the same page, apart from Confluence's save-time differences. A body
 * that isn't ADF is never the same. Too deep to compare counts as different.
 */
export function sameDocument(a: string, b: string) {
  if (a === b) return true;
  const x = parseDoc(a);
  const y = parseDoc(b);
  if (!x || !y) return false;
  try {
    return JSON.stringify(canonical(x)) === JSON.stringify(canonical(y));
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}
