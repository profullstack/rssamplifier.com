/**
 * Corpus opt-out by domain: listed in the directory, never in the corpus.
 *
 * The per-feed flag (`feeds.dataset_opt_out`, see dataset.js) is what every
 * corpus stream, the reader and MCP read_post check. This module keeps the
 * flag right for a whole publisher: `optOutHost` records the domain and flags
 * every feed already on it, and `optedOutHostFor` / `optedOutUrls` let the
 * insert paths flag a new feed on that domain as it is created, so nobody has
 * to remember the publisher when discovery finds their next feed.
 *
 * A recorded host covers its subdomains too (en.example.com, blog.example.com).
 */

import { nowIso } from './client.js';
import { removalHost } from './removals.js';

/** @typedef {import('@libsql/client').Client} Client */

/**
 * The host itself and each parent domain with at least two labels.
 * `a.b.example.com` -> [a.b.example.com, b.example.com, example.com].
 *
 * @param {string} host
 * @returns {string[]}
 */
export function hostCandidates(host) {
  const labels = String(host).split('.').filter(Boolean);
  const out = [];
  for (let i = 0; i <= labels.length - 2; i += 1) out.push(labels.slice(i).join('.'));
  return out;
}

/**
 * Normalise what an operator typed (a bare domain or any URL) to a host key.
 *
 * @param {string} input
 * @returns {string|null}
 */
export function corpusHost(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  return removalHost(s.includes('://') ? s : `https://${s}`);
}

/**
 * The recorded opt-out host covering this URL, or null.
 *
 * @param {Client} db
 * @param {string} url
 * @returns {Promise<string|null>}
 */
export async function optedOutHostFor(db, url) {
  const host = removalHost(url);
  if (!host) return null;
  const cands = hostCandidates(host);
  if (cands.length === 0) return null;
  const { rows } = await db.execute({
    sql: `select host from corpus_opt_out_hosts where host in (${cands.map(() => '?').join(', ')}) limit 1`,
    args: cands,
  });
  return rows.length > 0 ? String(rows[0].host) : null;
}

/**
 * Which of these URLs fall under an opted-out domain, in one query.
 *
 * @param {Client} db
 * @param {string[]} urls
 * @returns {Promise<Set<string>>} the subset of `urls` that is opted out
 */
export async function optedOutUrls(db, urls) {
  const hostOf = new Map();
  const cands = new Set();
  for (const u of urls) {
    const h = removalHost(u);
    if (!h) continue;
    const c = hostCandidates(h);
    hostOf.set(String(u), c);
    for (const x of c) cands.add(x);
  }
  if (cands.size === 0) return new Set();
  const all = [...cands];
  const hit = new Set();
  const CHUNK = 400;
  for (let i = 0; i < all.length; i += CHUNK) {
    const part = all.slice(i, i + CHUNK);
    const { rows } = await db.execute({
      sql: `select host from corpus_opt_out_hosts where host in (${part.map(() => '?').join(', ')})`,
      args: part,
    });
    for (const r of rows) hit.add(String(r.host));
  }
  if (hit.size === 0) return new Set();
  const out = new Set();
  for (const [u, c] of hostOf) if (c.some((x) => hit.has(x))) out.add(u);
  return out;
}

/**
 * Feeds whose feed URL or site URL is on `host` or a subdomain of it.
 *
 * @param {Client} db
 * @param {string} host
 */
async function feedsOnHost(db, host) {
  const { rows } = await db.execute({
    sql: `select id, slug, feed_url, site_url, title, dataset_opt_out from feeds
          where lower(feed_url) like ? or lower(site_url) like ?`,
    args: [`%${host}%`, `%${host}%`],
  });
  // `like` cannot anchor on a host boundary; confirm each hit properly.
  const under = (u) => {
    const h = u == null ? null : removalHost(String(u));
    return h != null && hostCandidates(h).includes(host);
  };
  return rows
    .filter((r) => under(r.feed_url) || under(r.site_url))
    .map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      feed_url: String(r.feed_url),
      title: r.title == null ? null : String(r.title),
      was_opted_out: Number(r.dataset_opt_out ?? 0) === 1,
    }));
}

/**
 * Record a domain as out of the corpus and flag every feed already on it.
 *
 * @param {Client} db
 * @param {{ host: string, reason?: string|null, requested_by?: string|null }} request
 * @returns {Promise<{ host: string, already_recorded: boolean, feeds: { slug: string, feed_url: string, title: string|null, was_opted_out: boolean }[] }>}
 */
export async function optOutHost(db, request) {
  const host = corpusHost(request.host);
  if (!host || !host.includes('.')) throw new Error(`not a domain: ${request.host}`);

  const res = await db.execute({
    sql: `insert into corpus_opt_out_hosts (host, reason, requested_by, created_at)
          values (?, ?, ?, ?) on conflict (host) do nothing`,
    args: [host, request.reason ?? null, request.requested_by ?? null, nowIso()],
  });
  const feeds = await feedsOnHost(db, host);
  for (const f of feeds) {
    if (!f.was_opted_out) {
      await db.execute({ sql: 'update feeds set dataset_opt_out = 1 where id = ?', args: [f.id] });
    }
  }
  return {
    host,
    already_recorded: Number(res.rowsAffected ?? 0) === 0,
    feeds: feeds.map(({ id: _id, ...rest }) => rest),
  };
}

/**
 * Lift a domain opt-out: forget the host and put its feeds back in the corpus.
 *
 * @param {Client} db
 * @param {string} input
 * @returns {Promise<{ host: string, removed: boolean, feeds: number }>}
 */
export async function liftHostOptOut(db, input) {
  const host = corpusHost(input);
  if (!host) throw new Error(`not a domain: ${input}`);
  const res = await db.execute({ sql: 'delete from corpus_opt_out_hosts where host = ?', args: [host] });
  const feeds = await feedsOnHost(db, host);
  for (const f of feeds) {
    await db.execute({ sql: 'update feeds set dataset_opt_out = 0 where id = ?', args: [f.id] });
  }
  return { host, removed: Number(res.rowsAffected ?? 0) > 0, feeds: feeds.length };
}

/**
 * Every recorded domain opt-out, for the operator script.
 *
 * @param {Client} db
 */
export async function listOptedOutHosts(db) {
  const { rows } = await db.execute(
    'select host, reason, requested_by, created_at from corpus_opt_out_hosts order by host',
  );
  return rows.map((r) => ({
    host: String(r.host),
    reason: r.reason == null ? null : String(r.reason),
    requested_by: r.requested_by == null ? null : String(r.requested_by),
    created_at: String(r.created_at),
  }));
}
