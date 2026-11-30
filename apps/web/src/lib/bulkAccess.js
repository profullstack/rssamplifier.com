import { dataset, apikeys } from '@rssamplifier/db';
import { apiKeyFromRequest, looksLikeApiKey, hashToken } from '@rssamplifier/auth';

import { db } from './db.js';
import { livePass, offerResponse } from './crawl-gateway.js';
import { funnel } from './x402Funnel.js';

/**
 * Who may take everything at once: the bulk export (/api/dataset/{name}) and
 * the firehose (/api/firehose).
 *
 * The $1 day pass is what these sell (see `benefits` in crawl-gateway.js).
 * Everything a reader uses (topic pages, posts, OPML, /api/feeds, search,
 * MCP) stays public; these two routes are the complete corpus, which a reader
 * never needs and a corpus builder always does.
 *
 * Who gets in, in order:
 *
 *   1. A live pass (x-crawl-pass, a cp_ bearer, the crawl_pass cookie, or a
 *      Power Key). Opens both routes for the day, no account needed.
 *   2. A verified account: a session, or an `rsa_` API key looked up in the
 *      database (never just its shape).
 *        - The firehose opens for any account. An account is a known person
 *          on a metered rung (6,000 an hour signed in), so the pass still
 *          sells them rate; making a person who signed in pay to read
 *          posts they can already page through would be charging for a
 *          format.
 *        - The bulk export keeps its licence rule for accounts: it was
 *          licence-only before the pass existed, and opening it to every
 *          free account would give away for a magic link what the pass
 *          sells for a dollar (accounts are free and unlimited). An account
 *          with no licence is offered the pass, same as anyone.
 *   3. Anyone else: 402 with the x402 offer and PAYMENT-REQUIRED. A proof
 *      sent back to the same URL is settled by the gate in proxy.js.
 *
 * A presented credential that is not one we know is still a 401: the fix for
 * a typo'd key is the key, not a dollar.
 */

/**
 * The account behind a session or an API key, verified.
 *
 * @param {Request} req
 * @returns {Promise<{ kind: 'none' } | { kind: 'bad', response: Response } | { kind: 'user', user: { id: string }, apiKeyId: string|null }>}
 */
export async function identify(req) {
  const presented = apiKeyFromRequest(req);
  // A cp_ bearer is a pass, and an expired or forged one is not an API key
  // either: the caller gets the offer, not "that is not a valid API key".
  if (presented && !presented.startsWith('cp_')) {
    if (!looksLikeApiKey(presented)) return { kind: 'bad', response: refuse(401, 'that is not a valid API key') };
    const client = db();
    const key = await apikeys.keyByHash(client, hashToken(presented));
    if (!key) return { kind: 'bad', response: refuse(401, 'unknown or revoked API key') };
    const apiKeyId = String(key.id);
    apikeys.touchKey(client, apiKeyId, key.last_used_at).catch(() => {});
    return { kind: 'user', user: { id: String(key.user_id) }, apiKeyId };
  }
  // Imported here, not at the top: auth.js reads next/headers, which only
  // resolves inside Next, and the gate's tests run under plain node.
  const { currentUser } = await import('./auth.js');
  const user = await currentUser().catch(() => null);
  return user ? { kind: 'user', user: { id: String(user.id) }, apiKeyId: null } : { kind: 'none' };
}

/**
 * @typedef {{ ok: true, via: 'pass', ref: string }
 *   | { ok: true, via: 'licence', user: { id: string }, grant: object, apiKeyId: string|null }
 *   | { ok: true, via: 'account', user: { id: string }, apiKeyId: string|null }
 *   | { ok: false, response: Response }} BulkAccess
 */

/**
 * @param {Request} req
 * @param {{
 *   licence: boolean,
 *   what: string,
 *   deps?: {
 *     livePass?: (req: Request) => Promise<{ ref: string } | null>,
 *     identify?: (req: Request) => Promise<any>,
 *     activeGrant?: (userId: string) => Promise<object|null>,
 *   },
 * }} opts  `licence`: an account also needs a corpus licence; `what` names the
 *   resource in the 402.
 * @returns {Promise<BulkAccess>}
 */
export async function bulkAccess(req, { licence, what, deps = {} }) {
  const pass = await (deps.livePass ?? livePass)(req);
  if (pass) return { ok: true, via: 'pass', ref: pass.ref };

  const who = await (deps.identify ?? identify)(req);
  if (who.kind === 'bad') return { ok: false, response: who.response };

  if (who.kind === 'user') {
    if (!licence) return { ok: true, via: 'account', user: who.user, apiKeyId: who.apiKeyId };
    const grant = await (deps.activeGrant ?? ((id) => dataset.activeGrant(db(), id)))(who.user.id);
    if (grant) return { ok: true, via: 'licence', user: who.user, grant, apiKeyId: who.apiKeyId };
    return {
      ok: false,
      response: offerResponse(
        req,
        `${what} needs a crawl pass ($1 a day, x402) or a corpus licence, and this account has neither.`,
        { licence: 'https://rssamp.com/sales', free: OPEN_SURFACES },
      ),
    };
  }

  return {
    ok: false,
    response: offerResponse(req, `${what} needs a crawl pass: $1 a day over x402, no account needed.`, {
      free: OPEN_SURFACES,
      howToPay: 'Sign the offer in PAYMENT-REQUIRED (or `accepts` below) and retry this URL with PAYMENT-SIGNATURE; the 200 carries a pass. Send it in x-crawl-pass from then on.',
    }),
  };
}

/** What stays free, said in every refusal so nobody concludes the directory closed. */
export const OPEN_SURFACES =
  'Topic pages, posts, /api/feeds, /api/search, /opml and the MCP server at /mcp stay free and public, no pass needed.';

/**
 * The safety net, called by a gated route right before it answers 200.
 * Anything that reaches here without an access grant is a leak, counted as
 * x402:unpaid_delivery (the target is 0) and refused instead of served.
 *
 * @param {BulkAccess|null|undefined} access
 * @param {Request} req
 * @returns {Response|null}  a refusal to send instead, or null to carry on
 */
export function guardDelivery(access, req) {
  const granted = access?.ok === true && ['pass', 'licence', 'account'].includes(access.via);
  if (granted) return null;
  funnel.count('unpaid_delivery', new URL(req.url).pathname);
  return refuse(402, 'this resource needs a crawl pass');
}

/**
 * @param {number} status
 * @param {string} error
 */
function refuse(status, error) {
  return Response.json(
    { error, buy: 'https://rssamp.com/crawl', sales: 'https://rssamp.com/sales' },
    { status, headers: { 'access-control-allow-origin': '*', 'cache-control': 'no-store' } },
  );
}
