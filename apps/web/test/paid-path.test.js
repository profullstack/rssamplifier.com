import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The paid path, end to end at the gate: offer, payment, pass, reads.
 *
 * Written against what production showed on 2026-11-30. A client that never
 * names itself (UA `node`, `python-httpx`) is not charged by the gate; it is
 * stopped by the throttle in proxy.js, which answers 402 with the gateway's
 * offer. A client that then signed that offer and retried the same URL with
 * X-PAYMENT was waved through by the gate as an ordinary caller -- the proof
 * was never settled -- and the throttle answered 402 again. Nobody was
 * charged, and nobody could buy. x402-gateway 0.19.0 settles the proof
 * wherever it arrives.
 *
 * CoinPay is faked here (verify says valid, settle says settled). The gateway
 * takes `fetch` when it is created, so the fake goes in before the import.
 */
process.env.COINPAY_X402_KEY = 'cp_test_0123456789abcdef0123456789abcdef';
process.env.CRAWL_PAY_TO = '0xCC3b072391AE7A8d10cF00DdC5F61DB2cA5541E5';
process.env.SITE_URL = 'https://rssamp.com';

const coinpayCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname;
  coinpayCalls.push(path);
  const body = path.endsWith('/verify') ? { valid: true, payment: { from: '0xPAYER' } } : { settled: true, txHash: '0xtx' };
  return new Response(JSON.stringify(body), { status: 200 });
};
const { gate, gateway, hasValidPass } = await import('../src/lib/crawl-gateway.js');
globalThis.fetch = realFetch;

const PAY_TO = process.env.CRAWL_PAY_TO;
const proof = (nonce) =>
  Buffer.from(
    JSON.stringify({
      x402Version: 2,
      scheme: 'exact',
      network: 'eip155:8453',
      payload: {
        signature: '0xsig',
        authorization: { from: '0xPAYER', to: PAY_TO, value: '1000000', validAfter: '0', validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce },
      },
    }),
  ).toString('base64');

const asNode = (path, headers = {}) => new Request(`https://rssamp.com${path}`, { headers: { 'user-agent': 'node', accept: 'application/json', ...headers } });

test('an unnamed client paying on the URL the throttle refused gets a pass, and the pass reads', async () => {
  // The gate leaves this caller to the throttle; the throttle is what quotes the offer.
  assert.ok(!(await gate(asNode('/api/topics'))));

  coinpayCalls.length = 0;
  const paid = await gate(asNode('/api/topics', { 'x-payment': proof('0xrsa1') }));
  assert.ok(paid, 'the proof is answered, not waved through');
  assert.equal(paid.status, 200);
  const body = await paid.json();
  assert.match(body.pass, /^cp_/);
  assert.deepEqual(coinpayCalls, ['/api/x402/verify', '/api/x402/settle']);

  // The pass puts the caller on the paid rung, by header or bearer, on any URL.
  assert.equal(await hasValidPass(asNode('/topics/technology', { 'x-crawl-pass': body.pass })), true);
  assert.equal(await hasValidPass(asNode('/api/dataset', { authorization: `Bearer ${body.pass}` })), true);
  assert.ok(!(await gate(asNode('/topics/technology', { 'x-crawl-pass': body.pass }))));
});

test('a client that keeps sending its proof after buying is not charged again', async () => {
  const { pass } = await (await gate(asNode('/api/topics', { 'payment-signature': proof('0xrsa2') }))).json();
  coinpayCalls.length = 0;
  assert.ok(!(await gate(asNode('/api/topics', { 'payment-signature': proof('0xrsa2'), 'x-crawl-pass': pass }))));
  assert.deepEqual(coinpayCalls, []);
});

test('a training crawler pays on any gated URL, as before', async () => {
  const ua = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot';
  const refused = await gate(new Request('https://rssamp.com/topics/technology', { headers: { 'user-agent': ua, accept: 'application/json' } }));
  assert.equal(refused.status, 402);
  assert.ok(refused.headers.get('payment-required'));
  const paid = await gate(new Request('https://rssamp.com/topics/technology', { headers: { 'user-agent': ua, 'x-payment': proof('0xrsa3') } }));
  assert.equal(paid.status, 200);
});

test('the throttle 402 carries PAYMENT-REQUIRED, read off the gateway', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/proxy.js', import.meta.url)), 'utf8');
  assert.match(source, /gateway\.paymentRequired\(1\)/);
  assert.match(source, /'payment-required': paymentRequired/);
  assert.ok(gateway.paymentRequired(1), 'the gateway produces the header when payments are on');
});

test('a paid read never opens the same URL to an unpaid caller (JSON, RSS, download)', async () => {
  const ua = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot';
  const { pass } = await (await gate(asNode('/api/topics', { 'x-payment': proof('0xrsa4') }))).json();
  for (const path of ['/api/topics', '/topics/technology', '/api/topics/technology/feed/rss', '/api/feeds/some-blog/feed/atom', '/api/dataset/posts']) {
    const at = (headers = {}) => new Request(`https://rssamp.com${path}`, { headers: { 'user-agent': ua, accept: 'application/json', ...headers } });
    // The paid request is let through to the route (and would warm any cache in front of it)...
    assert.ok(!(await gate(at({ 'x-crawl-pass': pass }))), `${path}: pass holder reads`);
    // ...and the unpaid request for the same URL straight after still gets only the offer,
    // marked so that no shared cache may store it or serve a stored copy in its place.
    const unpaid = await gate(at());
    assert.equal(unpaid?.status, 402, `${path}: unpaid caller is offered, not served`);
    assert.equal(unpaid.headers.get('cache-control'), 'no-store', path);
    assert.match(unpaid.headers.get('vary') ?? '', /X-Payment/i, path);
    assert.ok(unpaid.headers.get('payment-required'), path);
  }
});
