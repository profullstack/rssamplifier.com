import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { q } from '@rssamplifier/db';
import { connectTest } from '@rssamplifier/db/src/testdb.js';

import { checkSubmission } from '../src/check.js';

let db;

/** The real `fetch`; every test here stubs it to throw, so a stray fetch fails loudly. */
const realFetch = globalThis.fetch;

before(async () => {
  db = await connectTest();
  globalThis.fetch = () => {
    throw new Error('the check must only reach the network through its seams');
  };
});

after(async () => {
  globalThis.fetch = realFetch;
  db.close();
});

/** @returns {Promise<number>} */
async function feedCount() {
  const { rows } = await db.execute({ sql: 'select count(*) as n from feeds', args: [] });
  return Number(rows[0].n);
}

const noNetwork = {
  resolveFeed: async () => {
    throw new Error('should not have resolved');
  },
  scrapeFeed: async () => {
    throw new Error('should not have scraped');
  },
};

function fakeFeed(n) {
  return {
    title: 'Quiet Notes',
    description: 'A small blog.',
    siteUrl: 'https://quiet.example/',
    language: 'en',
    kind: 'blog',
    items: Array.from({ length: n }, (_, i) => ({
      title: `Post ${i}`,
      url: `https://quiet.example/p/${i}`,
      // Out of order on purpose: newest is i = 3.
      publishedAt: `2026-11-${String(10 + ((i * 7) % 10)).padStart(2, '0')}T00:00:00Z`,
    })),
  };
}

test('a new feed is described and nothing is written', async () => {
  const before = await feedCount();
  const res = await checkSubmission(db, 'https://quiet.example/', {
    resolveFeed: async () => ({ ok: true, feedUrl: 'https://quiet.example/feed.xml', feed: fakeFeed(8) }),
    scrapeFeed: noNetwork.scrapeFeed,
  });

  assert.equal(res.ok, true);
  assert.equal(res.source, 'feed');
  assert.equal(res.existing, null);
  assert.equal(res.submitAs, 'https://quiet.example/feed.xml');
  assert.equal(res.feed.title, 'Quiet Notes');
  assert.equal(res.feed.itemCount, 8);
  assert.equal(res.feed.newestAt, '2026-11-19T00:00:00.000Z');
  assert.equal(res.items.length, 5);
  assert.equal(await feedCount(), before);
});

test('a page with no feed falls back to the scraper and submits as typed', async () => {
  const res = await checkSubmission(db, 'https://nofeed.example/blog', {
    resolveFeed: async () => ({ ok: false, error: 'no-feed-found' }),
    scrapeFeed: async () => ({ ok: true, feedUrl: 'https://nofeed.example/blog#scraped', feed: fakeFeed(2) }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.source, 'scraped');
  assert.equal(res.submitAs, 'https://nofeed.example/blog');
});

test('a resolve failure comes back as the error submit would give', async () => {
  const res = await checkSubmission(db, 'https://broken.example/', {
    resolveFeed: async () => ({ ok: false, error: 'fetch-failed' }),
    scrapeFeed: noNetwork.scrapeFeed,
  });
  assert.deepEqual(res, { ok: false, url: 'https://broken.example/', error: 'fetch-failed' });
});

test('nothing usable is refused before anything is fetched', async () => {
  assert.equal((await checkSubmission(db, '', noNetwork)).error, 'invalid-url');
  assert.equal((await checkSubmission(db, 'not a url at all', noNetwork)).ok, false);
});

test('a feed already listed under the typed address is found without a fetch', async () => {
  await q.insertFeed(db, {
    slug: 'listed-blog',
    feed_url: 'https://listed.example/feed.xml',
    site_url: 'https://listed.example/',
    title: 'Listed Blog',
  });

  const before = await feedCount();
  const res = await checkSubmission(db, 'https://listed.example/feed.xml', noNetwork);

  assert.equal(res.ok, true);
  assert.equal(res.existing?.slug, 'listed-blog');
  assert.equal(res.existing?.path, '/listed-blog');
  assert.equal(await feedCount(), before);
});

test('a homepage whose feed is listed resolves to the listing', async () => {
  const res = await checkSubmission(db, 'https://listed.example/', {
    resolveFeed: async () => ({ ok: true, feedUrl: 'https://listed.example/feed.xml', feed: fakeFeed(1) }),
    scrapeFeed: noNetwork.scrapeFeed,
  });

  assert.equal(res.ok, true);
  assert.equal(res.existing?.slug, 'listed-blog');
});

test('a social source is recognised with no fetch at all', async () => {
  const before = await feedCount();
  const res = await checkSubmission(db, 'https://www.reddit.com/r/selfhosted/', noNetwork);

  assert.equal(res.ok, true);
  assert.equal(res.source, 'social');
  assert.equal(res.existing, null);
  assert.equal(await feedCount(), before);
});
