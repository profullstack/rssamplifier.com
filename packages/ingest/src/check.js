import { resolveFeed, scrapeFeed, normalizeUrl } from '@rssamplifier/feed';
import { q, social } from '@rssamplifier/db';
import { socialSourceFrom, socialPathFor } from '@rssamplifier/social';

/** Posts shown in the preview on the check step. */
const PREVIEW_ITEMS = 5;

/**
 * Look at a submission without adding it: the "Check" step of the guided submit.
 *
 * The same questions `submitOne` asks, in the same order, and nothing written.
 * That is the whole contract: a person sees what the directory would make of
 * the address (the feed it found, what it is called, what it published last)
 * before anything is stored, and the submit that follows is the ordinary one,
 * so the API, the MCP tool and the bulk paths are untouched by this.
 *
 * What comes back says what to post next. `submitAs` is the resolved feed URL
 * when there is one, so the real submit skips the page discovery this already
 * paid for; for a page with no feed of its own, or a social source, it is the
 * address as typed, because that is the form `submitOne` recognises.
 *
 * @param {import('@rssamplifier/db/src/pg.js').PgClient} db
 * @param {unknown} input
 * @param {{ resolveFeed?: typeof resolveFeed, scrapeFeed?: typeof scrapeFeed }} [deps] network seams, for tests
 * @returns {Promise<CheckResult>}
 *
 * @typedef {{
 *   ok: false, url: string, error: string,
 * } | {
 *   ok: true,
 *   source: 'feed'|'scraped'|'social',
 *   submitAs: string,
 *   existing: null | { slug: string, path: string, title: string },
 *   feed: {
 *     title: string, description: string, siteUrl: string|null, feedUrl: string,
 *     language: string, kind: string, itemCount: number, newestAt: string|null,
 *   },
 *   items: Array<{ title: string, url: string, publishedAt: string|null }>,
 * }} CheckResult
 */
export async function checkSubmission(db, input, deps = {}) {
  const resolve = deps.resolveFeed ?? resolveFeed;
  const scrape = deps.scrapeFeed ?? scrapeFeed;

  const raw = String(input ?? '').trim().slice(0, 2_000);
  if (!raw) return { ok: false, url: '', error: 'invalid-url' };

  // Social first, for the reason submitOne gives: a subreddit resolves fine as
  // plain RSS and would otherwise be described as a blog it will not become.
  // Nothing is fetched for one, here or on submit.
  const source = socialSourceFrom(raw);
  if (source) {
    const known = await social.feedBySocialRef(db, source.ref);
    return {
      ok: true,
      source: 'social',
      submitAs: raw,
      existing: known ? listed(known) : null,
      feed: {
        title: known ? String(known.title ?? source.title) : source.title,
        description: known ? String(known.description ?? '') : '',
        siteUrl: source.siteUrl,
        feedUrl: source.feedUrl,
        language: known ? String(known.language ?? '') : '',
        kind: 'social',
        itemCount: known ? Number(known.item_count ?? 0) : 0,
        newestAt: known?.last_published_at ? String(known.last_published_at) : null,
      },
      items: [],
    };
  }

  const url = normalizeUrl(raw);
  if (!url) return { ok: false, url: raw, error: 'invalid-url' };

  // Already here under the address as typed: no fetch at all.
  const known = await q.feedByUrl(db, url);
  if (known) return existingResult(known, url);

  let resolved = await resolve(url);
  const built = !resolved.ok && resolved.error === 'no-feed-found';
  if (built) resolved = await scrape(url);
  if (!resolved.ok) return { ok: false, url, error: String(resolved.error ?? 'no-feed-found') };

  const { feedUrl, feed } = resolved;

  // Here under the resolved address, which is the usual way a homepage turns
  // out to be listed already.
  const stored = await q.feedByUrl(db, feedUrl);
  if (stored) return existingResult(stored, feedUrl);

  const items = Array.isArray(feed.items) ? feed.items : [];

  return {
    ok: true,
    source: built ? 'scraped' : 'feed',
    submitAs: built ? url : feedUrl,
    existing: null,
    feed: {
      title: feed.title === '(untitled)' ? '' : String(feed.title ?? ''),
      description: String(feed.description ?? ''),
      siteUrl: feed.siteUrl ? String(feed.siteUrl) : null,
      feedUrl: String(feedUrl),
      language: String(feed.language ?? ''),
      kind: String(feed.kind ?? ''),
      itemCount: items.length,
      newestAt: newest(items),
    },
    items: items.slice(0, PREVIEW_ITEMS).map((item) => ({
      title: String(item.title ?? ''),
      url: String(item.url ?? ''),
      publishedAt: item.publishedAt ? String(item.publishedAt) : null,
    })),
  };
}

/**
 * @param {Record<string, unknown>} row a feeds row
 * @param {string} feedUrl
 * @returns {CheckResult}
 */
function existingResult(row, feedUrl) {
  return {
    ok: true,
    source: 'feed',
    submitAs: String(row.feed_url ?? feedUrl),
    existing: listed(row),
    feed: {
      title: String(row.title ?? ''),
      description: String(row.description ?? ''),
      siteUrl: row.site_url ? String(row.site_url) : null,
      feedUrl: String(row.feed_url ?? feedUrl),
      language: String(row.language ?? ''),
      kind: String(row.kind ?? ''),
      itemCount: Number(row.item_count ?? 0),
      newestAt: row.last_published_at ? String(row.last_published_at) : null,
    },
    items: [],
  };
}

/**
 * @param {Record<string, unknown>} row
 * @returns {{ slug: string, path: string, title: string }}
 */
function listed(row) {
  return {
    slug: String(row.slug),
    path: socialPathFor(/** @type {any} */ (row)),
    title: String(row.title ?? row.slug),
  };
}

/**
 * The most recent date among the items, whatever order the feed lists them in.
 *
 * @param {Array<{ publishedAt?: string|null }>} items
 * @returns {string|null}
 */
function newest(items) {
  let best = null;
  for (const item of items) {
    const at = item?.publishedAt ? Date.parse(String(item.publishedAt)) : NaN;
    if (Number.isFinite(at) && (best === null || at > best)) best = at;
  }
  return best === null ? null : new Date(best).toISOString();
}
