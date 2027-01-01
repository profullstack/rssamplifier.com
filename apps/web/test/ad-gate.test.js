import assert from 'node:assert/strict';
import { test } from 'node:test';

import { askAdFree } from '../src/lib/adGate.js';

const answer = (body, ok = true) => async () => ({ ok, json: async () => body });
const SIGNED_IN = 'theme=dark; signed_in=1';

test('a visitor sees ads, and the server is not asked', async () => {
  const never = async () => assert.fail('a visitor costs no request');
  assert.equal(await askAdFree({ cookie: '', fetch: never }), false);
  assert.equal(await askAdFree({ cookie: 'not_signed_in=1', fetch: never }), false);
});

test('a free account sees ads and a licensed one does not', async () => {
  assert.equal(await askAdFree({ cookie: SIGNED_IN, fetch: answer({ adFree: false }) }), false);
  assert.equal(await askAdFree({ cookie: SIGNED_IN, fetch: answer({ adFree: true }) }), true);
});

test('a signed-in reader whose plan cannot be read sees none', async () => {
  assert.equal(await askAdFree({ cookie: SIGNED_IN, fetch: answer({}, false) }), true);
  const down = async () => {
    throw new Error('offline');
  };
  assert.equal(await askAdFree({ cookie: SIGNED_IN, fetch: down }), true);
});
