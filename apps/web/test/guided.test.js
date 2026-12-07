import assert from 'node:assert/strict';
import { test } from 'node:test';

import { STEPS, stepStates, siteHost, shareRow, liveLocation, wantsLive } from '../src/lib/guided.js';

test('the steps are Website, Check, Review, Badge, Live, in that order', () => {
  assert.deepEqual(
    STEPS.map((s) => s.label),
    ['Website', 'Check', 'Review', 'Badge', 'Live'],
  );
});

test('steps before the current one are done and after it are still ahead', () => {
  const states = stepStates('review').map((s) => s.state);
  assert.deepEqual(states, ['done', 'done', 'current', 'todo', 'todo']);
  assert.equal(stepStates('nonsense')[0].state, 'current');
});

test('the share text names the site host without www', () => {
  assert.equal(siteHost('https://www.rssamp.com'), 'rssamp.com');
  assert.equal(siteHost('not a url'), 'rssamp.com');
});

test('the share row carries X, Bluesky and W3BS Social with the found-on line', () => {
  const links = shareRow({ url: 'https://rssamp.com/quiet', title: '  Quiet\n Notes ', base: 'https://rssamp.com' });
  const byId = Object.fromEntries(links.map((l) => [l.id, l.href]));

  assert.ok(byId.x.startsWith('https://x.com/intent/post?'));
  assert.ok(byId.bluesky.startsWith('https://bsky.app/intent/compose?'));
  assert.ok(byId.w3bs.startsWith('https://social.w3bs.org/intent/compose?'));
  assert.ok(byId.w3bs.includes(encodeURIComponent('Quiet Notes, found on rssamp.com')));
  assert.ok(byId.w3bs.includes(encodeURIComponent('https://rssamp.com/quiet')));
});

test('the live landing is built from the slug alone', () => {
  assert.equal(liveLocation('quiet-notes'), '/submit/live?feed=quiet-notes');
  assert.equal(liveLocation('a&b=c'), '/submit/live?feed=a%26b%3Dc');
});

test('only the exact value live asks for the guided landing', () => {
  assert.equal(wantsLive('live'), true);
  assert.equal(wantsLive('Live'), false);
  assert.equal(wantsLive(null), false);
  assert.equal(wantsLive('https://evil.example/'), false);
});
