#!/usr/bin/env node
/**
 * Keep a publisher in the directory but out of the corpus, at their request.
 *
 *   node packages/db/src/corpus-opt-out.js <slug | feed-url>
 *   node packages/db/src/corpus-opt-out.js <slug | feed-url> --undo
 *   node packages/db/src/corpus-opt-out.js --list
 *   node packages/db/src/corpus-opt-out.js --host <domain|url> [--reason …] [--by …]
 *   node packages/db/src/corpus-opt-out.js --host <domain|url> --undo
 *   node packages/db/src/corpus-opt-out.js --list-hosts
 *
 * --host covers a whole publisher: every feed on the domain or a subdomain now,
 * and every feed added on it later (the insert paths read corpus_opt_out_hosts).
 * Record the host BEFORE adding the feed when a publisher asks for that order.
 *
 * The opposite ask from remove-feed.js, and the two get confused: this one
 * leaves the feed page, its post links and its RSS exactly as they are. What
 * it changes is everything that hands the publisher's writing on — the four
 * /api/dataset streams skip the feed, and the reader and the MCP read_post
 * tool stop serving text extracted from their pages (they frame the
 * publisher's own page or link out instead).
 *
 * Runs against DATABASE_URL like remove-feed.js does.
 */

import { connect } from './client.js';
import { listOptedOut, setDatasetOptOut } from './dataset.js';
import { feedBySlug, feedByUrl } from './queries.js';
import { liftHostOptOut, listOptedOutHosts, optOutHost } from './corpus-hosts.js';

function parse(argv) {
  const out = { target: null, undo: false, list: false, listHosts: false, host: null, reason: null, by: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--list') out.list = true;
    else if (arg === '--list-hosts') out.listHosts = true;
    else if (arg === '--undo') out.undo = true;
    else if (arg === '--host') out.host = argv[++i] ?? null;
    else if (arg === '--reason') out.reason = argv[++i] ?? null;
    else if (arg === '--by') out.by = argv[++i] ?? null;
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else out.target = arg;
  }
  return out;
}

async function main() {
  const opts = parse(process.argv.slice(2));
  const db = connect();

  if (opts.list) {
    const feeds = await listOptedOut(db);
    if (feeds.length === 0) console.log('no feed is opted out');
    for (const f of feeds) console.log(`/${f.slug}  ${f.feed_url}${f.title ? `  (${f.title})` : ''}`);
    return;
  }

  if (opts.listHosts) {
    const hosts = await listOptedOutHosts(db);
    if (hosts.length === 0) console.log('no domain is opted out');
    for (const h of hosts) {
      console.log(`${h.host}  ${h.created_at}${h.requested_by ? `  by ${h.requested_by}` : ''}${h.reason ? `  (${h.reason})` : ''}`);
    }
    return;
  }

  if (opts.host) {
    if (opts.undo) {
      const r = await liftHostOptOut(db, opts.host);
      console.log(`${r.host}: ${r.removed ? 'opt-out lifted' : 'was not recorded'}; ${r.feeds} feed(s) back in the corpus`);
      return;
    }
    const r = await optOutHost(db, { host: opts.host, reason: opts.reason, requested_by: opts.by });
    console.log(`${r.host} is out of the corpus${r.already_recorded ? ' (already recorded)' : ''}; ${r.feeds.length} feed(s) on it now:`);
    for (const f of r.feeds) console.log(`  /${f.slug}  ${f.feed_url}${f.was_opted_out ? '  (already flagged)' : ''}`);
    return;
  }

  if (!opts.target) {
    console.error('usage: corpus-opt-out.js <slug|feed-url> [--undo] | --list | --host <domain> [--undo] | --list-hosts');
    process.exit(2);
  }

  const feed = opts.target.includes('://')
    ? await feedByUrl(db, opts.target)
    : await feedBySlug(db, opts.target.replace(/^\//, ''));
  if (!feed) {
    console.error(`no feed matches ${opts.target}`);
    process.exit(1);
  }

  const slug = String(feed.slug);
  const changed = await setDatasetOptOut(db, slug, !opts.undo);
  const state = opts.undo ? 'back in the corpus' : 'out of the corpus, still in the directory';
  console.log(`/${slug} (${feed.feed_url}) is ${state}${changed ? '' : ' (already was)'}`);
}

// connect() may open a Redis-backed write queue that holds the event loop, so
// the script says when it is done rather than waiting for something to close.
main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
