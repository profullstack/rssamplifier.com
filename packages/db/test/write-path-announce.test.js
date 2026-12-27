import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writePath, writeQueueEnabled } from '../src/client.js';

/**
 * Which write path a process takes, and whether it says so.
 *
 * The bug this exists for was not a failure. `REDIS_URL` was never set on
 * either production service, so `connect()` silently fell back to the
 * in-process queue while the Redis queue and its folding sat built and
 * dormant. Everything worked; it simply was not the thing everyone believed
 * was running, and nothing said otherwise.
 *
 * On Postgres the fallback is no queue at all: writes go straight to the pool
 * (`direct`), and `WRITE_QUEUE` is off unless a deployment asks for one
 * writer. The reason line still has to name why, for the same reason as
 * before.
 */

const remote = 'postgres://app:secret@db.example:5432/rssamp';

test('a broker and a remote database select the Redis queue', () => {
  const chosen = writePath({ url: remote, redis: 'redis://x:6379', enabled: true });

  assert.equal(chosen.path, 'redis');
  assert.match(chosen.why, /cluster/);
});

test('no REDIS_URL falls back, and says that is why', () => {
  // The exact production state this went unnoticed in, and the line that would
  // have made it obvious.
  const chosen = writePath({ url: remote, redis: undefined, enabled: true });

  assert.equal(chosen.path, 'direct');
  assert.match(chosen.why, /REDIS_URL/);
});

test('an empty REDIS_URL is treated as absent, not as a broker', () => {
  const chosen = writePath({ url: remote, redis: '', enabled: true });

  assert.equal(chosen.path, 'direct');
  assert.match(chosen.why, /REDIS_URL/);
});

test('WRITE_QUEUE off is reported as a choice, not as a missing broker', () => {
  const chosen = writePath({ url: remote, redis: 'redis://x:6379', enabled: false });

  assert.equal(chosen.path, 'direct');
  assert.match(chosen.why, /WRITE_QUEUE/);
});

test('the write worker itself never queues, however it is configured', () => {
  // `queue: false` is the process that drains the queue. Routing it back
  // through the queue would post every job straight back and nothing would
  // ever reach the database.
  const chosen = writePath({ url: remote, redis: 'redis://x:6379', enabled: true, queue: false });

  assert.equal(chosen.path, 'direct');
  assert.match(chosen.why, /drains/);
});

test('a local file database never reaches for a broker', () => {
  // The test suite and local development. Routing a file: URL through Redis
  // would make the suite depend on one.
  const chosen = writePath({ url: 'file:/tmp/x.db', redis: 'redis://x:6379', enabled: true });

  assert.equal(chosen.path, 'direct');
  assert.match(chosen.why, /file/);
});

/**
 * The write queue is its own switch, so turning the cache on cannot turn it on.
 *
 * `REDIS_URL` powers the cache as well as the queue. The danger in #138 is that
 * re-enabling the cache (the ordinary thing to want) would silently resurrect
 * the write-path serialiser and its throughput stall. `writeQueueEnabled` is
 * the one switch both the producer (`connect`) and the consumer (the poller's
 * worker) read, so setting `REDIS_URL` alone leaves the queue off and both
 * sides agree it is off.
 */
test('writeQueueEnabled is off by default — REDIS_URL alone does not arm the queue', () => {
  assert.equal(writeQueueEnabled({}), false);
  assert.equal(writeQueueEnabled({ REDIS_URL: 'redis://x:6379' }), false);
});

test('writeQueueEnabled honours the explicit opt-in, and only the truthy forms', () => {
  assert.equal(writeQueueEnabled({ WRITE_QUEUE: '1' }), true);
  assert.equal(writeQueueEnabled({ WRITE_QUEUE: 'true' }), true);
  assert.equal(writeQueueEnabled({ WRITE_QUEUE: 'TRUE' }), true);
  assert.equal(writeQueueEnabled({ WRITE_QUEUE: '0' }), false);
  assert.equal(writeQueueEnabled({ WRITE_QUEUE: 'false' }), false);
  assert.equal(writeQueueEnabled({ WRITE_QUEUE: 'yes' }), false);
});

test('the queue needs the opt-in on top of REDIS_URL, matching writePath', () => {
  // The consumer gate the poller applies: redisUrl && writeQueueEnabled(env).
  // It must agree with writePath, or the producer and consumer disagree about
  // whether the queue is live — the exact split this fix removes.
  const redis = 'redis://x:6379';
  const cacheOnly = { REDIS_URL: redis };
  const armed = { REDIS_URL: redis, WRITE_QUEUE: '1' };

  // Cache on, queue off: writePath stays direct and the worker gate is false.
  assert.equal(writePath({ url: remote, redis, enabled: writeQueueEnabled(cacheOnly) }).path, 'direct');
  assert.equal(Boolean(redis) && writeQueueEnabled(cacheOnly), false);

  // Explicitly armed: writePath routes to Redis and the worker gate is true.
  assert.equal(writePath({ url: remote, redis, enabled: writeQueueEnabled(armed) }).path, 'redis');
  assert.equal(Boolean(redis) && writeQueueEnabled(armed), true);
});

test('every path explains itself', () => {
  // The reason is the point. "direct" alone does not distinguish a
  // deliberate local run from a production service missing its broker.
  for (const settings of [
    { url: remote, redis: 'redis://x:6379', enabled: true },
    { url: remote, redis: undefined, enabled: true },
    { url: remote, redis: 'redis://x:6379', enabled: false },
    { url: 'file:/tmp/x.db', redis: undefined, enabled: true },
  ]) {
    const chosen = writePath(settings);
    assert.ok(chosen.why && chosen.why.length > 0, `no reason given for ${JSON.stringify(settings)}`);
  }
});
