import assert from 'node:assert/strict';
import { test } from 'node:test';

import { mintPass } from '@profullstack/x402-gateway';

/**
 * What the $1 pass sells since 2026-11-30: the firehose and the bulk export,
 * gated in lib/bulkAccess.js, with the paid-path funnel counted in
 * lib/x402Funnel.js. No database: identity and licences are injected.
 */
process.env.COINPAY_X402_KEY = 'cp_test_0123456789abcdef0123456789abcdef';
process.env.CRAWL_PAY_TO = '0xCC3b072391AE7A8d10cF00DdC5F61DB2cA5541E5';
process.env.SITE_URL = 'https://rssamp.com';
process.env.X402_FUNNEL_REPORT = '0';

const { bulkAccess, guardDelivery } = await import('../src/lib/bulkAccess.js');
const { livePass } = await import('../src/lib/crawl-gateway.js');
const { funnel, funnelReporter, foldPath, firstReadOf } = await import('../src/lib/x402Funnel.js');
const { decodeCursor, dedupeFirehose, encodeCursor, parseFirehoseQuery, MAX_LIMIT } = await import('../src/lib/firehose.js');

const req = (path, headers = {}) => new Request(`https://rssamp.com${path}`, { headers: { 'user-agent': 'curl/8', ...headers } });
const nobody = async () => ({ kind: 'none' });
const someone = async () => ({ kind: 'user', user: { id: 'u1' }, apiKeyId: null });
const noPass = async () => null;

async function pass(ref = 'sale-1') {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await mintPass({ secret: process.env.COINPAY_X402_KEY, ref, expiresAt: now + 3600, now });
  return token;
}

test('anonymous gets the x402 offer on the bulk export, with PAYMENT-REQUIRED', async () => {
  const before = funnel.totals().offer;
  const r = await bulkAccess(req('/api/dataset/items'), { licence: true, what: 'The bulk export', deps: { livePass: noPass, identify: nobody } });
  assert.equal(r.ok, false);
  assert.equal(r.response.status, 402);
  assert.ok(r.response.headers.get('payment-required'), 'the header an x402 client reads');
  assert.equal(r.response.headers.get('cache-control'), 'no-store');
  const body = await r.response.json();
  assert.ok(body.accepts.length > 0, 'the offer is in the body too');
  assert.match(body.free, /Topic pages, posts/);
  assert.equal(funnel.totals().offer, before + 1, 'counted as an offer');
});

test('a live pass opens both routes, whoever else the caller is', async () => {
  const token = await pass('sale-ok');
  for (const licence of [true, false]) {
    const r = await bulkAccess(req('/api/firehose', { 'x-crawl-pass': token }), { licence, what: 'x', deps: { identify: nobody } });
    assert.equal(r.ok, true);
    assert.equal(r.via, 'pass');
    assert.equal(r.ref, 'sale-ok');
  }
  // As a bearer too.
  assert.deepEqual(await livePass(req('/', { authorization: `Bearer ${token}` })), { ref: 'sale-ok' });
});

test('an expired or forged pass is no pass: the caller is offered one', async () => {
  const now = Math.floor(Date.now() / 1000);
  const { token: old } = await mintPass({ secret: process.env.COINPAY_X402_KEY, ref: 'old', expiresAt: now - 10, now: now - 100 });
  const { token: forged } = await mintPass({ secret: 'not-ours', ref: 'x', expiresAt: now + 3600, now });
  for (const t of [old, forged, 'cp_garbage.x']) {
    assert.equal(await livePass(req('/', { 'x-crawl-pass': t })), null);
  }
});

test('accounts: the firehose opens, the bulk export still needs a licence', async () => {
  const fh = await bulkAccess(req('/api/firehose'), { licence: false, what: 'x', deps: { livePass: noPass, identify: someone } });
  assert.equal(fh.ok, true);
  assert.equal(fh.via, 'account');

  const unlicensed = await bulkAccess(req('/api/dataset/items'), {
    licence: true,
    what: 'The bulk export',
    deps: { livePass: noPass, identify: someone, activeGrant: async () => null },
  });
  assert.equal(unlicensed.ok, false);
  assert.equal(unlicensed.response.status, 402, 'offered the pass, not just told to call sales');
  assert.ok(unlicensed.response.headers.get('payment-required'));

  const grant = { id: 'g1' };
  const licensed = await bulkAccess(req('/api/dataset/items'), {
    licence: true,
    what: 'x',
    deps: { livePass: noPass, identify: someone, activeGrant: async () => grant },
  });
  assert.equal(licensed.via, 'licence');
  assert.equal(licensed.grant, grant);
});

test('a credential we do not know is a 401, not an offer', async () => {
  const bad = async () => ({ kind: 'bad', response: Response.json({ error: 'unknown or revoked API key' }, { status: 401 }) });
  const r = await bulkAccess(req('/api/firehose'), { licence: false, what: 'x', deps: { livePass: noPass, identify: bad } });
  assert.equal(r.response.status, 401);
});

test('guardDelivery: anything without a grant is refused and counted as an unpaid delivery', () => {
  const before = funnel.totals().unpaid_delivery;
  assert.equal(guardDelivery({ ok: true, via: 'pass', ref: 'r' }, req('/api/firehose')), null);
  assert.equal(guardDelivery({ ok: true, via: 'account', user: { id: 'u' } }, req('/api/firehose')), null);
  for (const leak of [null, undefined, { ok: false }, { ok: true, via: 'anon' }]) {
    assert.equal(guardDelivery(leak, req('/api/firehose')).status, 402);
  }
  assert.equal(funnel.totals().unpaid_delivery, before + 4);
});

test('the funnel posts x402 buckets to CrawlProof, folded by path, once per flush', async () => {
  const posts = [];
  const r = funnelReporter({
    site: 'rssamp.com',
    everyMs: 60_000,
    fetch: async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body) });
      return new Response('{}', { status: 200 });
    },
  });
  r.count('offer', '/api/dataset/items?window=x');
  r.count('offer', '/api/dataset/items');
  r.count('settled', '/crawl');
  r.count('nonsense', '/');
  assert.equal(await r.flush(), true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'https://crawlproof.com/api/tracker/v1/bot-hits');
  assert.equal(posts[0].body.site, 'rssamp.com');
  assert.deepEqual(posts[0].body.hits, [
    { bucket: 'x402:offer', path: '/api/dataset/items', count: 2 },
    { bucket: 'x402:settled', path: '/crawl', count: 1 },
  ]);
  assert.equal(await r.flush(), null, 'nothing pending, nothing sent');
  assert.equal(foldPath('/topics/a/b/c?x=1'), '/topics/a/b');
});

test('first_read is once per pass', () => {
  assert.equal(firstReadOf('ref-a'), true);
  assert.equal(firstReadOf('ref-a'), false);
  assert.equal(firstReadOf(null), false);
});

test('firehose cursors round-trip, and since takes an ISO time or a cursor', () => {
  const c = encodeCursor('2026-11-30T01:02:03.004Z', 42);
  assert.deepEqual(decodeCursor(c), { createdAt: '2026-11-30T01:02:03.004Z', rowid: 42 });
  assert.equal(decodeCursor('nope'), null);

  const byCursor = parseFirehoseQuery(new URLSearchParams({ since: c }));
  assert.deepEqual(byCursor, { ok: true, since: null, cursor: { createdAt: '2026-11-30T01:02:03.004Z', rowid: 42 }, limit: 200 });

  const byTime = parseFirehoseQuery(new URLSearchParams({ since: '2026-11-30', limit: '5000' }));
  assert.equal(byTime.ok && byTime.since, '2026-11-30T00:00:00.000Z');
  assert.equal(byTime.ok && byTime.limit, MAX_LIMIT, 'capped');

  const now = Date.parse('2026-11-30T12:00:00Z');
  const dflt = parseFirehoseQuery(new URLSearchParams(), now);
  assert.equal(dflt.ok && dflt.since, '2026-11-29T12:00:00.000Z', 'the last day by default');

  assert.equal(parseFirehoseQuery(new URLSearchParams({ since: 'garbage!' })).ok, false);
  assert.equal(parseFirehoseQuery(new URLSearchParams({ limit: '0' })).ok, false);
});

test('the firehose collapses one story carried by several feeds into its first telling', () => {
  const rows = [
    { url: 'https://a.example/p1', title: 'Rust two point zero released today', cluster_key: 'k1', feed_slug: 'a' },
    { url: 'https://www.a.example/p1/?utm_source=rss', title: 'Mirror', cluster_key: 'k9', feed_slug: 'planet' },
    { url: 'https://b.example/x', title: 'Released today: Rust two point zero', cluster_key: 'k1', feed_slug: 'b' },
    { url: 'https://c.example/y', title: 'Something else entirely here', cluster_key: 'k2', feed_slug: 'c' },
  ];
  const out = dedupeFirehose(rows);
  assert.deepEqual(
    out.map((r) => [r.feed_slug, r.duplicates, r.alsoIn]),
    [
      ['a', 2, ['planet', 'b']],
      ['c', 0, []],
    ],
  );
  assert.ok(!('cluster_key' in out[0]));
});
