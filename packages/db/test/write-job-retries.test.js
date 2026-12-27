import assert from 'node:assert/strict';
import { test } from 'node:test';

import { UnrecoverableError } from 'bullmq';

import { queueConcurrency, runWriteJob } from '../src/writeQueue.js';

/**
 * Which write failures are worth another attempt.
 *
 * A retry costs a write slot for every attempt. Under SQLite the consumer ran
 * one slot — the cluster's only writer — so a doomed retry held it while every
 * other write queued behind it; on Postgres the consumer runs several slots, so
 * it wastes one rather than blocking all. Either way a retry that cannot go
 * differently is not worth a slot, which is what the decision below encodes.
 *
 * Both failure modes below were seen in production within an hour of the queue
 * being switched on: a constraint violation retried three times to no possible
 * effect, and a timing-out job that held the writer for over a minute.
 */

/** @param {(statements: unknown[]) => Promise<unknown>} batch */
const clientWith = (batch) => ({ batch: (statements) => batch(statements) });

test('a constraint violation is not retried', async () => {
  // Deterministic: the same statements against the same data fail the same way
  // for ever. This is the exact error that retried three times in production.
  const client = clientWith(async () => {
    throw new Error('SQLITE_CONSTRAINT: SQLite error: UNIQUE constraint failed: authors.slug');
  });

  await assert.rejects(
    () => runWriteJob(client, [{ sql: 'insert into authors values (1)' }]),
    (err) => {
      assert.ok(err instanceof UnrecoverableError, 'must tell BullMQ to stop retrying');
      assert.match(err.message, /authors\.slug/, 'the reason must survive');
      return true;
    },
  );
});

test('a syntax error is not retried either', async () => {
  const client = clientWith(async () => {
    throw new Error('SQLITE_ERROR: no such column: nope');
  });

  await assert.rejects(
    () => runWriteJob(client, [{ sql: 'select nope' }]),
    (err) => err instanceof UnrecoverableError,
  );
});

test('a timeout IS retried, because the next attempt can differ', async () => {
  // The distinction that matters. Refusing to retry these would throw away the
  // main thing the queue was wanted for.
  const client = clientWith(async () => {
    throw new Error('The operation was aborted due to timeout');
  });

  await assert.rejects(
    () => runWriteJob(client, [{ sql: 'update feeds set x = 1' }]),
    (err) => {
      assert.ok(!(err instanceof UnrecoverableError), 'a timeout must stay retryable');
      assert.match(err.message, /timeout/);
      return true;
    },
  );
});

test('a transport failure is retried', async () => {
  const client = clientWith(async () => {
    throw new Error('fetch failed');
  });

  await assert.rejects(
    () => runWriteJob(client, [{ sql: 'update feeds set x = 1' }]),
    (err) => !(err instanceof UnrecoverableError),
  );
});

test('an empty job does no work and touches no client', async () => {
  let called = false;
  const client = clientWith(async () => {
    called = true;
    return [];
  });

  assert.deepEqual(await runWriteJob(client, []), []);
  assert.equal(called, false, 'an empty job must not take the writer at all');
});

test('a successful job returns one encoded result per statement', async () => {
  const client = clientWith(async (statements) =>
    statements.map(() => ({ rows: [], rowsAffected: 1, columns: [], columnTypes: [] })),
  );

  const results = await runWriteJob(client, [{ sql: 'a' }, { sql: 'b' }]);
  assert.equal(results.length, 2);
});

/**
 * The consumer is concurrent on Postgres.
 *
 * `concurrency: 1` was the #138 ceiling — one transaction's latency, cluster
 * wide — and it was only ever there for SQLite's single writer. Postgres takes
 * concurrent writers, so the worker runs several jobs at once. The number is
 * explicit (opts), then WRITE_QUEUE_CONCURRENCY, then the pool size, and is
 * never allowed to fall back to 1.
 */
test('queueConcurrency prefers an explicit value', () => {
  assert.equal(queueConcurrency({ concurrency: 6 }), 6);
  // A fraction is floored to a whole number of workers.
  assert.equal(queueConcurrency({ concurrency: 7.9 }), 7);
});

test('queueConcurrency reads WRITE_QUEUE_CONCURRENCY, then DB_POOL_MAX', () => {
  const saved = { c: process.env['WRITE_QUEUE_CONCURRENCY'], p: process.env['DB_POOL_MAX'] };
  try {
    process.env['WRITE_QUEUE_CONCURRENCY'] = '12';
    process.env['DB_POOL_MAX'] = '4';
    assert.equal(queueConcurrency({}), 12);

    delete process.env['WRITE_QUEUE_CONCURRENCY'];
    assert.equal(queueConcurrency({}), 4);
  } finally {
    if (saved.c === undefined) delete process.env['WRITE_QUEUE_CONCURRENCY'];
    else process.env['WRITE_QUEUE_CONCURRENCY'] = saved.c;
    if (saved.p === undefined) delete process.env['DB_POOL_MAX'];
    else process.env['DB_POOL_MAX'] = saved.p;
  }
});

test('queueConcurrency never collapses back to the SQLite-era single writer', () => {
  const saved = { c: process.env['WRITE_QUEUE_CONCURRENCY'], p: process.env['DB_POOL_MAX'] };
  try {
    delete process.env['WRITE_QUEUE_CONCURRENCY'];
    delete process.env['DB_POOL_MAX'];
    // Nothing configured, and every invalid value, lands on the default — which
    // is greater than one, so the #138 ceiling cannot return by omission.
    assert.ok(queueConcurrency({}) > 1);
    assert.ok(queueConcurrency({ concurrency: 0 }) > 1);
    assert.ok(queueConcurrency({ concurrency: -3 }) > 1);
    assert.ok(queueConcurrency({ concurrency: Number.NaN }) > 1);
  } finally {
    if (saved.c === undefined) delete process.env['WRITE_QUEUE_CONCURRENCY'];
    else process.env['WRITE_QUEUE_CONCURRENCY'] = saved.c;
    if (saved.p === undefined) delete process.env['DB_POOL_MAX'];
    else process.env['DB_POOL_MAX'] = saved.p;
  }
});
