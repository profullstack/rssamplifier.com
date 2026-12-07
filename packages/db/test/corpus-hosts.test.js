import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';

import { connectTest } from '../src/testdb.js';
import * as q from '../src/queries.js';
import {
  corpusHost,
  hostCandidates,
  liftHostOptOut,
  listOptedOutHosts,
  optOutHost,
  optedOutHostFor,
} from '../src/corpus-hosts.js';

let db;
before(async () => {
  db = await connectTest();
});
after(() => db.close());

async function flag(slug) {
  return Number((await q.feedBySlug(db, slug)).dataset_opt_out);
}

test('host keys and parent-domain candidates', () => {
  assert.equal(corpusHost('WWW.Example.com'), 'example.com');
  assert.equal(corpusHost('https://example.com/en/feed.xml'), 'example.com');
  assert.deepEqual(hostCandidates('a.b.example.com'), ['a.b.example.com', 'b.example.com', 'example.com']);
  assert.deepEqual(hostCandidates('com'), []);
});

test('optOutHost flags existing feeds on the domain and subdomains only', async () => {
  await q.insertFeed(db, { slug: 'pub-en', feed_url: 'https://pub.example/en/feed.xml', site_url: 'https://pub.example/en/', title: 'EN' });
  await q.insertFeed(db, { slug: 'pub-blog', feed_url: 'https://blog.pub.example/rss', title: 'Blog' });
  await q.insertFeed(db, { slug: 'not-pub', feed_url: 'https://notpub.example/rss', title: 'Other' });

  const r = await optOutHost(db, { host: 'https://www.pub.example/', reason: 'test', requested_by: 'someone' });
  assert.equal(r.host, 'pub.example');
  assert.equal(r.already_recorded, false);
  assert.deepEqual(r.feeds.map((f) => f.slug).sort(), ['pub-blog', 'pub-en']);
  assert.equal(await flag('pub-en'), 1);
  assert.equal(await flag('pub-blog'), 1);
  assert.equal(await flag('not-pub'), 0);

  assert.equal((await optOutHost(db, { host: 'pub.example' })).already_recorded, true);
  assert.equal((await listOptedOutHosts(db)).length, 1);
});

test('a feed added later on an opted-out domain is born opted out, by either insert path', async () => {
  assert.equal(await optedOutHostFor(db, 'https://zh.pub.example/feed.xml'), 'pub.example');
  await q.insertFeed(db, { slug: 'pub-zh', feed_url: 'https://pub.example/zh/feed.xml', title: 'ZH' });
  assert.equal(await flag('pub-zh'), 1);

  const n = await q.insertFeedsBulk(db, [
    { slug: 'pub-ja', feed_url: 'https://ja.pub.example/feed.xml', title: 'JA', next_fetch_at: new Date().toISOString() },
    { slug: 'open-bulk', feed_url: 'https://open.example/feed.xml', title: 'Open', next_fetch_at: new Date().toISOString() },
  ]);
  assert.equal(n, 2);
  assert.equal(await flag('pub-ja'), 1);
  assert.equal(await flag('open-bulk'), 0);
});

test('liftHostOptOut forgets the host and returns its feeds to the corpus', async () => {
  const r = await liftHostOptOut(db, 'pub.example');
  assert.equal(r.removed, true);
  assert.equal(await flag('pub-en'), 0);
  assert.equal(await optedOutHostFor(db, 'https://pub.example/en/feed.xml'), null);
});
