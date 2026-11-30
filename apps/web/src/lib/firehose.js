import { dedupeItems } from '@rssamplifier/feed';

/**
 * The firehose's cursor and dedupe, kept apart from the route so they can be
 * tested without a database or a request scope.
 *
 * The cursor is opaque to the caller and is (created_at, rowid) underneath:
 * the position in `feed_items_created_idx`. Handing back the last row's
 * position, rather than a timestamp, is what makes "every post exactly once"
 * hold when several posts share a millisecond, which a bulk insert does all
 * the time.
 */

export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 1000;
/** With no `since`, the last day: enough to start a sync, bounded for a casual GET. */
export const DEFAULT_LOOKBACK_MS = 24 * 3600 * 1000;

/**
 * @param {string} createdAt
 * @param {number} rowid
 */
export function encodeCursor(createdAt, rowid) {
  return Buffer.from(JSON.stringify([String(createdAt), Number(rowid)])).toString('base64url');
}

/**
 * @param {string} raw
 * @returns {{ createdAt: string, rowid: number } | null}
 */
export function decodeCursor(raw) {
  if (!raw || !/^[A-Za-z0-9_-]{8,200}$/.test(raw)) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(v) || v.length !== 2) return null;
    const [createdAt, rowid] = v;
    if (typeof createdAt !== 'string' || !Number.isSafeInteger(rowid) || rowid < 0) return null;
    if (!Number.isFinite(Date.parse(createdAt))) return null;
    return { createdAt, rowid };
  } catch {
    return null;
  }
}

/**
 * Read `since` (an ISO time or a cursor) and `limit`.
 *
 * @param {URLSearchParams} params
 * @param {number} [now]
 * @returns {{ ok: true, since: string|null, cursor: { createdAt: string, rowid: number }|null, limit: number }
 *   | { ok: false, error: string }}
 */
export function parseFirehoseQuery(params, now = Date.now()) {
  const rawLimit = params.get('limit');
  let limit = DEFAULT_LIMIT;
  if (rawLimit !== null) {
    const n = Number.parseInt(rawLimit, 10);
    if (!Number.isFinite(n) || n < 1) return { ok: false, error: `limit must be 1-${MAX_LIMIT}` };
    limit = Math.min(n, MAX_LIMIT);
  }

  const raw = (params.get('cursor') ?? params.get('since') ?? '').trim();
  if (!raw) return { ok: true, since: new Date(now - DEFAULT_LOOKBACK_MS).toISOString(), cursor: null, limit };

  // An ISO time first: a date like 2026-11-30 is also valid base64url.
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const t = Date.parse(raw);
    if (!Number.isFinite(t)) return { ok: false, error: 'since is not a valid ISO-8601 time' };
    return { ok: true, since: new Date(t).toISOString(), cursor: null, limit };
  }
  const cursor = decodeCursor(raw);
  if (!cursor) return { ok: false, error: 'since must be an ISO-8601 time or a cursor this endpoint handed out' };
  return { ok: true, since: null, cursor, limit };
}

/**
 * Collapse the same post carried by several feeds into its first telling.
 *
 * Two keys, either one enough: the same canonical URL, or the same story
 * (`cluster_key`, the sorted content words of a headline of four or more,
 * which is how topic rivers group syndicated copies). The survivor carries
 * `duplicates` (how many copies were folded into it) and `alsoIn` (their
 * feeds). Ingest order is kept, so the first feed to carry a story keeps it.
 *
 * Within one page: a copy ingested a page later is a row of its own. Syndicated
 * copies are almost always crawled within minutes of each other, so a page of
 * hundreds catches nearly all of them, and a cross-page check would be a
 * lookup per row against a table with no index on either key.
 *
 * @param {object[]} rows
 */
export function dedupeFirehose(rows) {
  /** @type {Map<string, any>} */
  const byUrl = new Map();
  const unique = [];
  for (const row of rows) {
    const url = normaliseUrl(row.url);
    const seen = url ? byUrl.get(url) : null;
    if (seen) {
      seen._also.push(row.feed_slug);
      continue;
    }
    const kept = { ...row, _also: [] };
    if (url) byUrl.set(url, kept);
    unique.push(kept);
  }
  // dedupeItems keeps the first of each cluster and counts the rest; it drops
  // their feeds, so collect those first.
  /** @type {Map<string, string[]>} */
  const clusterFeeds = new Map();
  for (const row of unique) {
    if (!row.cluster_key) continue;
    const list = clusterFeeds.get(row.cluster_key) ?? [];
    list.push(row.feed_slug, ...row._also);
    clusterFeeds.set(row.cluster_key, list);
  }
  return dedupeItems(unique).map((row) => {
    const { _also, cluster_key: key, ...rest } = row;
    const others = key ? (clusterFeeds.get(key) ?? []).slice(1) : _also;
    const alsoIn = [...new Set(others.filter((s) => s && s !== row.feed_slug))];
    return { ...rest, duplicates: Number(row.duplicates ?? 0) + _also.length, alsoIn };
  });
}

/** @param {unknown} url */
function normaliseUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const u = new URL(url);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) if (/^utm_/i.test(k)) u.searchParams.delete(k);
    return `${u.host.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return null;
  }
}

/**
 * A row as the reader sees it: no paging state.
 *
 * @param {Record<string, unknown>} row
 */
export function shapeFirehoseRow(row) {
  const { cursor_rowid: _c, ...rest } = row;
  return rest;
}
