import { shareLinks } from '@profullstack/bulk-submit/share';

/**
 * The guided submit, as steps: paste one address, see what the directory makes
 * of it, review it, optionally take a webring row, and land on the live page.
 *
 * Only the presentation is new. The add itself is the ordinary `/api/submit`
 * form post, so the API, the MCP `submit_feed` tool and the bulk paths behave
 * exactly as before; see `checkSubmission` in @rssamplifier/ingest for the
 * read-only half that the check step runs.
 */
export const STEPS = /** @type {const} */ ([
  { id: 'website', label: 'Website' },
  { id: 'check', label: 'Check' },
  { id: 'review', label: 'Review' },
  { id: 'badge', label: 'Badge' },
  { id: 'live', label: 'Live' },
]);

/**
 * Each step with whether it is done, current or still ahead.
 *
 * @param {string} current a step id
 * @returns {Array<{ id: string, label: string, n: number, state: 'done'|'current'|'todo' }>}
 */
export function stepStates(current) {
  const at = Math.max(
    0,
    STEPS.findIndex((s) => s.id === current),
  );
  return STEPS.map((s, i) => ({
    ...s,
    n: i + 1,
    state: i < at ? 'done' : i === at ? 'current' : 'todo',
  }));
}

/**
 * The host the share text names: "<title>, found on rssamp.com".
 *
 * @param {string} base the site's own origin, from siteUrl()
 * @returns {string}
 */
export function siteHost(base) {
  try {
    return new URL(base).host.replace(/^www\./, '');
  } catch {
    return 'rssamp.com';
  }
}

/**
 * Share links for a feed or a post page, as plain hrefs.
 *
 * @param {{ url: string, title: string, base: string }} o
 * @returns {Array<{ id: string, label: string, href: string }>}
 */
export function shareRow({ url, title, base }) {
  const clean = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return shareLinks({ url, title: clean || siteHost(base), site: siteHost(base) });
}

/**
 * Where the add lands when it came through the guided form.
 *
 * Built here from the slug alone rather than from anything the client sent, so
 * the redirect can only ever point at this site's own live step.
 *
 * @param {string} slug
 * @returns {string}
 */
export function liveLocation(slug) {
  return `/submit/live?feed=${encodeURIComponent(String(slug))}`;
}

/**
 * Whether a form post asked for the guided landing.
 *
 * @param {unknown} value the `then` field
 * @returns {boolean}
 */
export function wantsLive(value) {
  return value === 'live';
}
