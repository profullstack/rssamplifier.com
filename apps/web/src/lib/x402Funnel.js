/**
 * The paid path, counted.
 *
 * A pass has been on sale since 2026-09 and until 2026-11-30 nobody could
 * actually buy one: the proof was never settled (x402-gateway 0.19.0). That
 * went unnoticed for months because nothing counted the steps between "we
 * offered a price" and "somebody read with what they bought". These five
 * counters are those steps, posted to CrawlProof once a minute as `x402:`
 * events on rssamp's project, next to the `bot:swarm` hits the gateway
 * already reports there:
 *
 *   x402:offer            a 402 carrying the offer went out (gate, throttle,
 *                         or a pass-gated route)
 *   x402:attempt          a request arrived carrying PAYMENT-SIGNATURE or
 *                         X-PAYMENT
 *   x402:settled          a payment settled and a pass was minted (onSale)
 *   x402:first_read       the first request a pass made that was let through
 *   x402:unpaid_delivery  a pass-gated route served its content with no pass,
 *                         licence or verified account behind it. Target 0: it
 *                         is a leak detector, counted in the route guard.
 *
 * Edge-clean on purpose (no node: imports), because proxy.js counts here too.
 * In-memory, per process: a restart loses at most a minute of counts, and
 * can count a second first_read for a pass that was mid-day when it happened.
 * Both are acceptable for a funnel whose question is "is anybody getting
 * through", and neither needs a table.
 */

const env = process.env;

export const FUNNEL_EVENTS = ['offer', 'attempt', 'settled', 'first_read', 'unpaid_delivery'];

/** One minute, like the gateway's own bot-hit report. */
const FLUSH_MS = 60_000;
/** CrawlProof takes at most 200 rows a call; keep one spare for the overflow row. */
const MAX_ROWS = 199;
/** How many pass refs are remembered for first_read. A day's sales, many times over. */
const SEEN_MAX = 5_000;

/**
 * A path folded to its first three segments, so an unbounded set of item
 * URLs becomes a bounded set of rows: /api/dataset/items stays itself,
 * /topics/a/b/c becomes /topics/a/b.
 *
 * @param {string} path
 */
export function foldPath(path) {
  const clean = String(path || '/').split('?')[0] || '/';
  const parts = clean.split('/').slice(0, 4);
  return parts.join('/') || '/';
}

/**
 * A reporter: count(event, path) now, one POST a minute.
 *
 * @param {{ url?: string, site?: string, fetch?: typeof fetch, everyMs?: number, enabled?: boolean }} [opts]
 */
export function funnelReporter(opts = {}) {
  const url = opts.url ?? 'https://crawlproof.com/api/tracker/v1/bot-hits';
  const every = opts.everyMs ?? FLUSH_MS;
  const enabled = opts.enabled ?? true;
  /** @type {Map<string, number>} */
  let pending = new Map();
  let timer = null;
  const totals = Object.fromEntries(FUNNEL_EVENTS.map((e) => [e, 0]));

  const flush = async () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending.size) return null;
    const hits = [...pending].map(([key, count]) => {
      const [bucket, path] = key.split('\u0000');
      return { bucket, path, count };
    });
    pending = new Map();
    if (!enabled) return null;
    try {
      const doFetch = opts.fetch ?? globalThis.fetch;
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ site: opts.site, hits }),
      });
      return res.ok;
    } catch {
      // A funnel that cannot report must never fail the request it counted.
      return false;
    }
  };

  return {
    /**
     * @param {string} event one of FUNNEL_EVENTS
     * @param {string} [path]
     */
    count(event, path = '/') {
      if (!FUNNEL_EVENTS.includes(event)) return;
      totals[event] += 1;
      const folded = foldPath(path);
      let key = `x402:${event}\u0000${folded}`;
      if (!pending.has(key) && pending.size >= MAX_ROWS) key = `x402:${event}\u0000/`;
      pending.set(key, (pending.get(key) ?? 0) + 1);
      if (!timer) {
        timer = setTimeout(flush, every);
        timer.unref?.();
      }
    },
    flush,
    /** Counts since this process started, for tests and debugging. */
    totals: () => ({ ...totals }),
    pending: () => new Map(pending),
  };
}

function defaultSite() {
  try {
    return new URL(env['SITE_URL'] || 'https://rssamp.com').hostname.replace(/^www\./, '');
  } catch {
    return 'rssamp.com';
  }
}

/** The process-wide reporter. `X402_FUNNEL_REPORT=0` keeps counting but never posts. */
export const funnel = funnelReporter({
  site: env['CRAWLPROOF_SITE'] || defaultSite(),
  enabled: env['X402_FUNNEL_REPORT'] !== '0',
});

/** Refs of passes already seen reading, oldest first (a Map keeps insertion order). */
const seen = new Map();

/**
 * Whether this is the first time this process has seen this pass read, and
 * remember it. A bounded LRU: the oldest ref is forgotten first.
 *
 * @param {string|null|undefined} ref
 * @returns {boolean}
 */
export function firstReadOf(ref) {
  if (!ref) return false;
  if (seen.has(ref)) return false;
  seen.set(ref, true);
  if (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value);
  return true;
}

/** Whether a request carries an x402 payment proof, in either header a payer sends. */
export function carriesProof(request) {
  return Boolean(
    (request.headers.get('payment-signature') ?? '').trim() || (request.headers.get('x-payment') ?? '').trim(),
  );
}
