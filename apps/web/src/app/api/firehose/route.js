import { dataset } from '@rssamplifier/db';

import { bulkAccess, guardDelivery } from '../../../lib/bulkAccess.js';
import { db, siteUrl } from '../../../lib/db.js';
import { dedupeFirehose, encodeCursor, parseFirehoseQuery, shapeFirehoseRow } from '../../../lib/firehose.js';

export const dynamic = 'force-dynamic';

/**
 * The firehose: every post from every feed, deduplicated, in ingest order,
 * from a cursor.
 *
 *   GET /api/firehose?since=<ISO time | cursor>&limit=<1-1000>
 *
 * What the crawl pass sells (with the bulk export): the whole directory as one
 * incremental stream. A reader resumes from `next` and sees every post once,
 * which no amount of paging through topic rivers gives them, because a river
 * is a sample of its topic and a post in no topic is in no river.
 *
 * Gated in lib/bulkAccess.js: a live pass, or any signed-in account or API
 * key. Anyone else gets the x402 offer.
 *
 * @param {Request} req
 */
export async function GET(req) {
  const access = await bulkAccess(req, { licence: false, what: 'The firehose' });
  if (!access.ok) return access.response;

  const url = new URL(req.url);
  const q = parseFirehoseQuery(url.searchParams);
  if (!q.ok) {
    return Response.json(
      { error: q.error, example: `${siteUrl()}/api/firehose?since=2026-11-30T00:00:00Z&limit=200` },
      { status: 400, headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' } },
    );
  }

  const rows = await dataset.firehosePage(db(), {
    since: q.since,
    afterCreated: q.cursor?.createdAt ?? null,
    afterRowid: q.cursor?.rowid ?? null,
    limit: q.limit,
  });

  const last = rows[rows.length - 1];
  // With nothing new, the cursor the caller came with is still where to resume.
  const next = last
    ? encodeCursor(String(last.created_at), Number(last.cursor_rowid))
    : q.cursor
      ? encodeCursor(q.cursor.createdAt, q.cursor.rowid)
      : null;
  const items = dedupeFirehose(rows).map(shapeFirehoseRow);

  const leak = guardDelivery(access, req);
  if (leak) return leak;

  const base = siteUrl();
  return Response.json(
    {
      since: q.cursor ? null : q.since,
      read: rows.length,
      count: items.length,
      collapsed: rows.length - items.length,
      // A full page means there is more right now; a short one means you are
      // caught up and should come back later with `next`.
      more: rows.length === q.limit,
      next,
      nextUrl: `${base}/api/firehose?since=${encodeURIComponent(next ?? String(q.since))}&limit=${q.limit}`,
      items,
    },
    {
      headers: {
        'access-control-allow-origin': '*',
        'cache-control': 'private, no-store',
        'x-firehose-access': access.via,
      },
    },
  );
}
