import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { q } from '@rssamplifier/db';
import { connectTest } from '@rssamplifier/db/src/testdb.js';

/**
 * The guided form's landing: `/api/submit` sends a browser that posted
 * `then=live` to the live step, and everything else where it always went.
 *
 * Uses a feed that is already listed, so the submit settles inline without a
 * fetch; `fetch` is stubbed to throw to prove it.
 */

let db;
let POST;
const realFetch = globalThis.fetch;

before(async () => {
  db = await connectTest();
  // lib/db.js connects lazily on first use, from DATABASE_URL.
  const url = new URL(process.env['TEST_DATABASE_URL'] ?? 'postgres://postgres:postgres@127.0.0.1:5439/postgres');
  url.pathname = `/${db.databaseName}`;
  process.env['DATABASE_URL'] = url.toString();
  globalThis.fetch = () => {
    throw new Error('an already-listed feed must not be fetched');
  };

  await q.insertFeed(db, {
    slug: 'guided-listed',
    feed_url: 'https://guided.example/feed.xml',
    site_url: 'https://guided.example/',
    title: 'Guided Listed',
  });

  ({ POST } = await import('../src/app/api/submit/route.js'));
});

after(async () => {
  globalThis.fetch = realFetch;
  const { db: shared } = await import('../src/lib/db.js');
  shared().close();
  db.close();
});

/**
 * @param {Record<string, string>} fields
 * @param {string} [accept]
 */
function post(fields, accept = 'text/html') {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return POST(
    new Request('https://rssamp.com/api/submit', {
      method: 'POST',
      body: form,
      headers: { accept, 'x-forwarded-for': '203.0.113.7' },
    }),
  );
}

test('the guided form lands on the live step for its one feed', async () => {
  const res = await post({
    input: 'https://guided.example/feed.xml',
    email: 'someone@example.com',
    then: 'live',
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/submit/live?feed=guided-listed');
});

test('without then=live a single feed still lands on its own page', async () => {
  const res = await post({ input: 'https://guided.example/feed.xml', email: 'someone@example.com' });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/guided-listed');
});

test('any other then value is ignored', async () => {
  const res = await post({
    input: 'https://guided.example/feed.xml',
    email: 'someone@example.com',
    then: 'https://evil.example/',
  });
  assert.equal(res.headers.get('location'), '/guided-listed');
});

test('an agent posting the same form still gets JSON', async () => {
  const res = await post(
    { input: 'https://guided.example/feed.xml', email: 'someone@example.com', then: 'live' },
    'application/json',
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.accepted[0].slug, 'guided-listed');
});
