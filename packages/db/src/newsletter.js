import { randomBytes } from 'node:crypto';

import { nowIso } from './client.js';

/**
 * The weekly digest's storage: who is on it, what each week said, and who a
 * week has been sent to.
 *
 * Being on the list is a column on `users` (1 by default, the owner's call)
 * rather than a list of its own, so there is no second copy of an address to
 * fall out of step with the account. The unsubscribe link carries the
 * account id and a random token; neither the web nor the poller needs a
 * shared secret to make or check one.
 *
 * @typedef {import('@libsql/client').Client} Client
 * @typedef {{ week: string, subject: string, text: string, html: string, data: object, created_at: string, finished_at: string|null, sent_count: number }} Issue
 */

/**
 * @param {Client} db
 * @param {string} userId
 * @returns {Promise<boolean|null>} null when there is no such account
 */
export async function subscribed(db, userId) {
  const { rows } = await db.execute({
    sql: 'select newsletter from users where id = ? limit 1',
    args: [userId],
  });
  if (!rows[0]) return null;
  return Number(rows[0].newsletter) === 1;
}

/**
 * @param {Client} db
 * @param {string} userId
 * @param {boolean} on
 * @returns {Promise<boolean>} whether the account exists
 */
export async function setSubscribed(db, userId, on) {
  const { rows } = await db.execute({
    sql: 'update users set newsletter = ? where id = ? returning id',
    args: [on ? 1 : 0, userId],
  });
  return rows.length > 0;
}

/**
 * The account an unsubscribe link names, if its token is the account's.
 *
 * Compared in the database on both values at once, so a wrong token and a
 * wrong id are the same miss.
 *
 * @param {Client} db
 * @param {string} userId
 * @param {string} token
 * @returns {Promise<{ id: string, email: string, subscribed: boolean }|null>}
 */
export async function userForToken(db, userId, token) {
  if (!userId || !token || token.length < 20) return null;
  const { rows } = await db.execute({
    sql: 'select id, email, newsletter from users where id = ? and newsletter_token = ? limit 1',
    args: [String(userId), String(token)],
  });
  const row = rows[0];
  if (!row) return null;
  return { id: String(row.id), email: String(row.email), subscribed: Number(row.newsletter) === 1 };
}

/**
 * The account's unsubscribe token, made on first use.
 *
 * @param {Client} db
 * @param {string} userId
 * @returns {Promise<string>}
 */
export async function tokenFor(db, userId) {
  const fresh = randomBytes(18).toString('base64url');
  const { rows } = await db.execute({
    sql: `update users set newsletter_token = coalesce(newsletter_token, ?)
           where id = ? returning newsletter_token`,
    args: [fresh, userId],
  });
  return String(rows[0]?.newsletter_token ?? '');
}

/**
 * How many accounts are on the list, and how many there are.
 *
 * @param {Client} db
 * @returns {Promise<{ subscribers: number, accounts: number }>}
 */
export async function listSize(db) {
  const { rows } = await db.execute({
    sql: 'select count(*) filter (where newsletter = 1) as subscribers, count(*) as accounts from users',
    args: [],
  });
  return { subscribers: Number(rows[0]?.subscribers ?? 0), accounts: Number(rows[0]?.accounts ?? 0) };
}

/**
 * Subscribers a week has not been addressed to yet, oldest account first.
 *
 * @param {Client} db
 * @param {string} week
 * @param {number} limit
 * @returns {Promise<Array<{ id: string, email: string }>>}
 */
export async function pendingFor(db, week, limit) {
  const { rows } = await db.execute({
    sql: `select u.id, u.email from users u
           where u.newsletter = 1
             -- A CoinPay-only account has no address yet (coinpay.js).
             and u.email not like '%@coinpay.invalid'
             and not exists (select 1 from newsletter_sends s where s.week = ? and s.user_id = u.id)
           order by u.created_at asc, u.id asc
           limit ?`,
    args: [week, limit],
  });
  return rows.map((r) => ({ id: String(r.id), email: String(r.email) }));
}

/**
 * Claim one reader for a week. False when the row already exists, which is
 * how a second poller (or a restarted one) never mails anybody twice.
 *
 * @param {Client} db
 * @param {string} week
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
export async function claimSend(db, week, userId) {
  const { rows } = await db.execute({
    sql: `insert into newsletter_sends (week, user_id, status, at) values (?, ?, 'sending', ?)
          on conflict do nothing returning user_id`,
    args: [week, userId, nowIso()],
  });
  return rows.length > 0;
}

/**
 * @param {Client} db
 * @param {string} week
 * @param {string} userId
 * @param {{ ok: boolean, error?: string }} outcome
 */
export async function finishSend(db, week, userId, outcome) {
  await db.execute({
    sql: 'update newsletter_sends set status = ?, at = ?, error = ? where week = ? and user_id = ?',
    args: [outcome.ok ? 'sent' : 'failed', nowIso(), outcome.ok ? null : String(outcome.error ?? 'failed').slice(0, 300), week, userId],
  });
}

/**
 * @param {Client} db
 * @param {string} week
 * @returns {Promise<Issue|null>}
 */
export async function issueFor(db, week) {
  const { rows } = await db.execute({
    sql: 'select * from newsletter_issues where week = ? limit 1',
    args: [week],
  });
  return rows[0] ? shapeIssue(rows[0]) : null;
}

/**
 * The newest issue that has started going out.
 *
 * @param {Client} db
 * @returns {Promise<Issue|null>}
 */
export async function latestIssue(db) {
  const { rows } = await db.execute({
    sql: 'select * from newsletter_issues order by week desc limit 1',
    args: [],
  });
  return rows[0] ? shapeIssue(rows[0]) : null;
}

/**
 * Store a week's issue once. A second build for the same week keeps the first,
 * so every reader of a week gets the same mail.
 *
 * @param {Client} db
 * @param {{ week: string, subject: string, text: string, html: string, data: object }} issue
 * @returns {Promise<Issue>}
 */
export async function saveIssue(db, issue) {
  await db.execute({
    sql: `insert into newsletter_issues (week, subject, text, html, data, created_at)
          values (?, ?, ?, ?, ?, ?) on conflict (week) do nothing`,
    args: [issue.week, issue.subject, issue.text, issue.html, JSON.stringify(issue.data ?? {}), nowIso()],
  });
  return /** @type {Issue} */ (await issueFor(db, issue.week));
}

/**
 * Bring a week's counters up to date, and close it when nobody is left.
 *
 * @param {Client} db
 * @param {string} week
 * @param {boolean} done
 */
export async function closeIssue(db, week, done) {
  await db.execute({
    sql: `update newsletter_issues
             set sent_count = (select count(*) from newsletter_sends s where s.week = ? and s.status = 'sent'),
                 finished_at = case when ? = 1 then coalesce(finished_at, ?) else finished_at end
           where week = ?`,
    args: [week, done ? 1 : 0, nowIso(), week],
  });
}

/**
 * Per-status counts for a week.
 *
 * @param {Client} db
 * @param {string} week
 * @returns {Promise<Record<string, number>>}
 */
export async function sendCounts(db, week) {
  const { rows } = await db.execute({
    sql: 'select status, count(*) as n from newsletter_sends where week = ? group by status',
    args: [week],
  });
  return Object.fromEntries(rows.map((r) => [String(r.status), Number(r.n)]));
}

/**
 * Listing activity during the issue's fixed seven-day window. Each source is
 * read separately and capped before the result is merged; a ranking never
 * needs to load the 477k-row feed directory into application memory. For the
 * public ranking, recent publication is an indexed yes/no signal per feed;
 * exact post counts stay in the bounded owner metrics query below.
 *
 * @param {Client} db
 * @param {{ since: string, until?: string, limit?: number }} opts
 */
export async function digestData(db, { since, until = new Date().toISOString(), limit = 500 }) {
  const [newFeeds, newCount, recentPublications, follows, votes, comments] = await Promise.all([
    db.execute({
      sql: `select id, slug, title, description, image_url, category, created_at from feeds
             where created_at >= ? and created_at < ? and status = 'active'
             order by created_at desc
             limit ?`,
      args: [since, until, limit],
    }),
    db.execute({
      sql: `select count(*) as n from feeds where created_at >= ? and created_at < ? and status = 'active'`,
      args: [since, until],
    }),
    db.execute({
      sql: `select id, slug, title, description, image_url, category, 1 as posts
              from feeds
             where last_published_at >= ? and last_published_at < ? and status = 'active'
             order by last_published_at desc
             limit ?`,
      args: [since, until, limit],
    }),
    db.execute({
      sql: `select f.id, f.slug, f.title, f.description, f.image_url, f.category,
                   count(*) as follows
              from follows fo join feeds f on f.id = fo.feed_id
             where fo.created_at >= ? and fo.created_at < ? and f.status = 'active'
             group by f.id, f.slug, f.title, f.description, f.image_url, f.category
             order by count(*) desc, f.title
             limit ?`,
      args: [since, until, limit],
    }),
    db.execute({
      sql: `select f.id, f.slug, f.title, f.description, f.image_url, f.category,
                   sum(r.liked + greatest(r.vote, 0)) as votes
              from post_reactions r
              join feed_items i on i.id = r.item_id
              join feeds f on f.id = i.feed_id
             where r.updated_at >= ? and r.updated_at < ? and f.status = 'active'
               and (r.liked = 1 or r.vote > 0)
             group by f.id, f.slug, f.title, f.description, f.image_url, f.category
             order by sum(r.liked + greatest(r.vote, 0)) desc, f.title
             limit ?`,
      args: [since, until, limit],
    }),
    db.execute({
      sql: `select f.id, f.slug, f.title, f.description, f.image_url, f.category,
                   count(*) as comments
              from comments c
              join feed_items i on i.id = c.item_id
              join feeds f on f.id = i.feed_id
             where c.created_at >= ? and c.created_at < ? and c.deleted_at is null
               and f.status = 'active'
             group by f.id, f.slug, f.title, f.description, f.image_url, f.category
             order by count(*) desc, f.title
             limit ?`,
      args: [since, until, limit],
    }),
  ]);

  const plain = (/** @type {{ rows: any[] }} */ r) => r.rows.map((row) => ({ ...row }));
  const byId = new Map();
  const merge = (rows, metric) => {
    for (const row of rows) {
      const id = String(row.id);
      const listing = byId.get(id) ?? {
        id,
        slug: String(row.slug),
        title: String(row.title),
        description: String(row.description ?? ''),
        image_url: row.image_url == null ? null : String(row.image_url),
        category: String(row.category ?? ''),
        posts: 0,
        follows: 0,
        votes: 0,
        comments: 0,
        isNew: false,
      };
      if (metric === 'isNew') listing.isNew = true;
      else listing[metric] = Number(row[metric] ?? 0);
      byId.set(id, listing);
    }
  };
  merge(plain(newFeeds), 'isNew');
  merge(plain(recentPublications), 'posts');
  merge(plain(follows), 'follows');
  merge(plain(votes), 'votes');
  merge(plain(comments), 'comments');
  return {
    newFeedCount: Number(newCount.rows[0]?.n ?? 0),
    signals: [...byId.values()],
    since,
    until,
  };
}

/** Weekly metrics for the listings an account can manage: claimed author profiles and curated rings. */
export async function ownedDigestData(db, userId, { since, until, limit = 50 }) {
  const [authors, rings] = await Promise.all([
    db.execute({
      sql: `select 'author' as kind, a.id, a.slug, a.name as title, p.public,
                   (select count(distinct i.id) from feed_authors fa
                     join feed_items i on i.feed_id = fa.feed_id
                    where fa.author_id = a.id and i.published_at >= ? and i.published_at < ?) as posts,
                   (select count(*) from feed_authors fa
                     join follows fo on fo.feed_id = fa.feed_id
                    where fa.author_id = a.id and fo.created_at >= ? and fo.created_at < ?) as follows,
                   (select coalesce(sum(r.liked + greatest(r.vote, 0)), 0) from feed_authors fa
                     join feed_items i on i.feed_id = fa.feed_id
                     join post_reactions r on r.item_id = i.id
                    where fa.author_id = a.id and r.updated_at >= ? and r.updated_at < ?
                      and (r.liked = 1 or r.vote > 0)) as votes,
                   (select count(*) from feed_authors fa
                     join feed_items i on i.feed_id = fa.feed_id
                     join comments c on c.item_id = i.id
                    where fa.author_id = a.id and c.created_at >= ? and c.created_at < ?
                      and c.deleted_at is null) as comments
              from author_profiles p join authors a on a.id = p.author_id
             where p.owner_user_id = ? and p.claimed_at is not null
             order by p.claimed_at desc, a.name
             limit ?`,
      args: [since, until, since, until, since, until, since, until, String(userId), limit],
    }),
    db.execute({
      sql: `select 'ring' as kind, r.slug, r.title, r.public,
                   (select count(*) from ring_events e where e.ring_slug = r.slug and e.kind = 'view'
                     and e.created_at >= ? and e.created_at < ?) as views,
                   (select count(*) from ring_events e where e.ring_slug = r.slug and e.kind = 'like'
                     and e.created_at >= ? and e.created_at < ?) as votes
              from rings r
             where r.owner_id = ? and r.kind = 'curated'
             order by r.updated_at desc
             limit ?`,
      args: [since, until, since, until, String(userId), limit],
    }),
  ]);
  return [...authors.rows, ...rings.rows].map((row) => ({ ...row }));
}

/** @param {any} row @returns {Issue} */
function shapeIssue(row) {
  let data = {};
  try {
    data = JSON.parse(String(row.data ?? '{}'));
  } catch {
    data = {};
  }
  return {
    week: String(row.week),
    subject: String(row.subject),
    text: String(row.text),
    html: String(row.html),
    data,
    created_at: String(row.created_at),
    finished_at: row.finished_at ? String(row.finished_at) : null,
    sent_count: Number(row.sent_count ?? 0),
  };
}
