import { newsletter } from '@rssamplifier/db';
import { sendEmail, emailEnabled } from '@rssamplifier/mail';
import { promoBlock, promoBlockSync } from '@profullstack/cross-promo';
import { rankListings, renderDigest, sendBatches, unsubscribeHeaders } from '@profullstack/weekly-digest';

import { siteOrigin } from './render.js';

/**
 * The weekly digest: what it says, when it goes, and the pass that sends it.
 *
 * Runs in the poller on a short timer and does nothing outside its slot, so
 * "weekly" is a fact about the clock rather than about when the process last
 * restarted. The rules, in the order they matter:
 *
 *   1. **One issue per week.** The ranked top ten and promo are built once and
 *      stored; each owner's own listings are added when their mail is prepared.
 *   2. **Claim before sending.** A reader's row for the week is written first,
 *      so a crash or a deploy mid-batch costs that reader one digest and never
 *      sends anybody a second copy.
 *   3. **Never a late surprise.** A week that has not started by the end of its
 *      window is skipped, not sent on Wednesday because the poller came back
 *      then. A week already under way finishes whenever it can.
 *   4. **Nothing to say, nothing sent.** An issue with every section empty is
 *      not mailed.
 */

/** Monday, 15:00 UTC: morning in the Americas, afternoon in Europe. */
export const DEFAULT_SLOT = { day: 1, hour: 15 };

/** Hours after the slot in which a week may still start. */
export const DEFAULT_WINDOW_HOURS = 24;

/** Readers mailed per pass, and the gap between two sends. */
export const DEFAULT_BATCH = 100;
export const SEND_GAP_MS = 600;

/** Stands in for each reader's own unsubscribe link inside a stored issue. */
export const UNSUBSCRIBE_SLOT = '{{unsubscribe_url}}';

const DAY_MS = 86_400_000;
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/**
 * The ISO week a moment falls in: '2026-W44'.
 *
 * @param {Date} date
 * @returns {string}
 */
export function isoWeek(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const year = d.getUTCFullYear();
  const week = Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/**
 * The slot from `NEWSLETTER_SLOT` ("MON 15:00", UTC), or the default.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ day: number, hour: number }}
 */
export function slotConfig(env = process.env) {
  const m = /^\s*([a-z]{3})\w*\s+(\d{1,2})(?::00)?\s*$/i.exec(String(env['NEWSLETTER_SLOT'] ?? ''));
  if (!m) return DEFAULT_SLOT;
  const day = DAYS.indexOf(m[1].toUpperCase());
  const hour = Number(m[2]);
  if (day < 0 || hour > 23) return DEFAULT_SLOT;
  return { day, hour };
}

/**
 * This week's slot (the ISO week of `now`, Monday to Sunday).
 *
 * @param {Date} now
 * @param {{ day: number, hour: number }} [slot]
 * @returns {Date}
 */
export function slotOfWeek(now, slot = DEFAULT_SLOT) {
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const offset = (slot.day + 6) % 7;
  return new Date(monday.getTime() + offset * DAY_MS + slot.hour * 3_600_000);
}

/**
 * The next slot strictly after `now`.
 *
 * @param {Date} now
 * @param {{ day: number, hour: number }} [slot]
 * @returns {Date}
 */
export function nextSlot(now, slot = DEFAULT_SLOT) {
  const here = slotOfWeek(now, slot);
  return here.getTime() > now.getTime() ? here : new Date(here.getTime() + 7 * DAY_MS);
}

/**
 * The link in a reader's mail that takes them off the list in one click.
 *
 * @param {string} origin
 * @param {string} userId
 * @param {string} token
 * @returns {string}
 */
export function unsubscribeUrl(origin, userId, token) {
  return `${origin}/newsletter/unsubscribe?u=${encodeURIComponent(userId)}&t=${encodeURIComponent(token)}`;
}

/**
 * The headers a mailbox draws its own unsubscribe button from (RFC 2369 and
 * the one-click POST of RFC 8058).
 *
 * @param {string} url
 * @returns {Record<string, string>}
 */
export function listHeaders(url) {
  return unsubscribeHeaders({ url });
}

const PROMO_OPTIONS = {
  site: 'rssamp.com',
  audience: ['publishers', 'podcasters'],
  limit: 4,
  campaign: 'weekly-digest',
};

/**
 * Build the shared issue from ranked weekly feed signals. Per-account claimed
 * profiles and rings are added when each recipient's message is prepared.
 *
 * @param {Awaited<ReturnType<typeof newsletter.digestData>>} data
 * @param {{ week: string, origin?: string, owned?: object[], promo?: object }} opts
 * @returns {{ week: string, subject: string, text: string, html: string, data: object }|null}
 */
export function renderIssue(data, { week, origin = siteOrigin(), owned = [], promo } = {}) {
  const top = rankListings(data?.signals ?? [], { limit: 10 }).map((listing) => ({
    rank: listing.rank,
    title: String(listing.title || 'Untitled feed'),
    url: `${origin}/${encodeURIComponent(String(listing.slug))}`,
    tagline: listing.description ? String(listing.description) : undefined,
    category: listing.category ? String(listing.category) : undefined,
    logo: listing.image_url ? String(listing.image_url) : undefined,
    isNew: Boolean(listing.isNew),
  }));
  if (!top.length) return null;

  const crossPromo = promo ?? promoBlockSync(PROMO_OPTIONS);
  const rendered = renderDigest({
    site: { name: 'RSSAmp', url: origin, accent: '#1f5fa8' },
    issue: { key: week, dateLabel: `Week ${week}` },
    top,
    owned,
    promo: crossPromo,
    intro: "Ranked from this week's new feeds, recent publications, follows, likes and comments.",
    reason: 'You get this because your RSSAmp account is subscribed to its weekly digest.',
    links: {
      unsubscribe: UNSUBSCRIBE_SLOT,
      preferences: `${origin}/account#newsletter`,
      browse: origin,
    },
  });
  return {
    week,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    data: { ...data, top, promo: crossPromo },
  };
}

/** Build only the listings managed by this account, with measured activity in the issue window. */
async function ownedItemsFor(db, userId, issue, origin) {
  const since = issue.data?.since ?? new Date(Date.now() - 7 * DAY_MS).toISOString();
  const until = issue.data?.until ?? new Date().toISOString();
  const rows = await newsletter.ownedDigestData(db, userId, { since, until });
  return rows.map((row) => {
    const ring = row.kind === 'ring';
    const slug = String(row.slug);
    const url = ring ? `${origin}/ring/${encodeURIComponent(slug)}` : `${origin}/authors/${encodeURIComponent(slug)}`;
    const isPublic = Number(row.public) === 1;
    return {
      title: String(row.title),
      url,
      statusLabel: `${isPublic ? 'Public' : 'Hidden'} ${ring ? 'ring' : 'profile'}`,
      statusTone: isPublic ? 'live' : 'hidden',
      ...(row.views != null ? { views: Number(row.views) } : {}),
      ...(row.follows != null ? { follows: Number(row.follows) } : {}),
      ...(row.posts != null ? { posts: Number(row.posts) } : {}),
      ...(row.votes != null ? { votes: Number(row.votes) } : {}),
      ...(row.comments != null ? { comments: Number(row.comments) } : {}),
      cta: {
        label: ring ? 'Manage your rings' : 'Edit your author profile',
        url: ring ? `${origin}/account#webrings` : `${origin}/authors/${encodeURIComponent(slug)}/edit`,
      },
    };
  });
}

/**
 * Put one reader's own link into a stored issue.
 *
 * @param {{ text: string, html: string }} issue
 * @param {string} url
 */
export function personalize(issue, url) {
  return {
    text: issue.text.split(UNSUBSCRIBE_SLOT).join(url),
    html: issue.html.split(UNSUBSCRIBE_SLOT).join(esc(url)),
  };
}

/**
 * One pass of the weekly send.
 *
 * `dryRun` reads everything and writes nothing: no issue is stored, nobody is
 * claimed, nothing is mailed. It reports who would be mailed and what.
 *
 * @param {import('@libsql/client').Client} db
 * @param {{
 *   now?: Date,
 *   dryRun?: boolean,
 *   force?: boolean,
 *   limit?: number,
 *   gapMs?: number,
 *   env?: NodeJS.ProcessEnv,
 *   transport?: { send: (m: object) => Promise<{ ok: boolean, error?: string }>, enabled: () => boolean },
 *   promo?: object,
 * }} [opts]
 */
export async function runNewsletter(db, opts = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const origin = siteOrigin(env);
  const slot = slotConfig(env);
  const windowHours = Number(env['NEWSLETTER_WINDOW_HOURS']) || DEFAULT_WINDOW_HOURS;
  const limit = opts.limit ?? (Number(env['NEWSLETTER_BATCH']) || DEFAULT_BATCH);
  const gapMs = opts.gapMs ?? SEND_GAP_MS;
  const transport = opts.transport ?? { send: sendEmail, enabled: emailEnabled };
  const dryRun = Boolean(opts.dryRun);

  const week = isoWeek(now);
  const at = slotOfWeek(now, slot);
  const base = { week, slot: at.toISOString(), next: nextSlot(now, slot).toISOString(), dryRun };

  if (!opts.force && now.getTime() < at.getTime()) return { ...base, status: 'waiting' };

  let issue = await newsletter.issueFor(db, week);
  if (!issue) {
    if (!opts.force && now.getTime() > at.getTime() + windowHours * 3_600_000) {
      return { ...base, status: 'missed-window' };
    }
    const until = at.toISOString();
    const since = new Date(at.getTime() - 7 * DAY_MS).toISOString();
    const data = await newsletter.digestData(db, { since, until });
    const promo = opts.promo ?? (await promoBlock(PROMO_OPTIONS));
    const built = renderIssue(data, { week, origin, promo });
    if (!built) return { ...base, status: 'nothing-to-say' };
    if (dryRun) {
      const size = await newsletter.listSize(db);
      return { ...base, status: 'dry-run', recipients: size.subscribers, subject: built.subject, text: built.text };
    }
    issue = await newsletter.saveIssue(db, built);
  } else if (issue.finished_at) {
    return { ...base, status: 'sent', sent: issue.sent_count };
  }

  if (dryRun) {
    const pending = await newsletter.pendingFor(db, week, 100_000);
    return { ...base, status: 'dry-run', recipients: pending.length, subject: issue.subject, text: issue.text };
  }

  const off = ['0', 'false', 'off'].includes(String(env['NEWSLETTER_SEND'] ?? '').toLowerCase());
  if (off) return { ...base, status: 'disabled' };
  if (!transport.enabled()) return { ...base, status: 'email-not-configured' };

  const batch = await newsletter.pendingFor(db, week, limit);
  const messages = [];
  for (const reader of batch) {
    const url = unsubscribeUrl(origin, reader.id, await newsletter.tokenFor(db, reader.id));
    const owned = await ownedItemsFor(db, reader.id, issue, origin);
    const recipientIssue = renderIssue(issue.data, {
      week,
      origin,
      owned,
      promo: issue.data?.promo ?? {},
    });
    const body = personalize(recipientIssue ?? issue, url);
    if (!(await newsletter.claimSend(db, week, reader.id))) continue;
    messages.push({
      userId: reader.id,
      message: {
        to: reader.email,
        subject: issue.subject,
        text: body.text,
        html: body.html,
        headers: listHeaders(url),
      },
    });
  }

  const results = await sendBatches(messages.map(({ message }) => message), {
    send: async (message) => {
      const outcome = await transport.send(message);
      if (!outcome?.ok) throw new Error(outcome?.error || 'mail transport reported not sent');
      return outcome;
    },
    batchSize: 1,
    concurrency: 1,
    pauseMs: gapMs,
  });
  let sent = 0;
  let failed = 0;
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index];
    const outcome = { ok: !result.error, error: result.error };
    await newsletter.finishSend(db, week, messages[index].userId, outcome);
    if (outcome.ok) sent += 1;
    else failed += 1;
  }

  const done = batch.length < limit;
  await newsletter.closeIssue(db, week, done);
  return { ...base, status: done ? 'finished' : 'sending', sent, failed };
}

/** @param {unknown} s */
function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
