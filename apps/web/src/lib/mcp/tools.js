import { q, newId, authors as people, trends, webrings } from '@rssamplifier/db';
import { topicSlug } from '@rssamplifier/feed';
import { submitCatalogue, hashIp, EXPRESS_MAX } from '@rssamplifier/ingest';
import { submitFeedTool } from '@profullstack/submit-feed/core';
import { loadAuthorProfile } from '../authorProfile.js';
import { overridesFromBody, profileUrl } from '../openprofile.js';
import { adminEmails, callerOf, claimVerdict, fetchPage, isOwner, profiles as profileStore } from '../profileAuth.js';
import { hop, hopUrl, hostEntry, memberEntry, ringFile, ringUrl } from '../openwebring.js';
import { loadRing } from '../rings.js';
import { embedDocument, embedSite } from '../ringEmbed.js';
import { newsletterPreview, newsletterStatus } from '../newsletterApi.js';

import { db, siteUrl } from '../db.js';
import { OPTED_OUT, readerView } from '../reader.js';
import { freshness } from '../freshness.js';
import { clampRawInput } from '../submitted.js';
import { clip, plainText } from './text.js';
import { WEBHOOK_TOOLS } from './webhookTools.js';
import { clientIp } from '@profullstack/x402-gateway/edge';
import { EMAIL_REQUIRED, INTERNAL_TOKEN_HEADER, resolveSubmitter } from '../submitter.js';
import { resolveTopics, topicQueryArg, topicSegment } from '../topicSet.js';

/**
 * What an agent can do with the directory.
 *
 * These are the JSON API's capabilities with the HTTP taken off: same queries,
 * same numbers, described rather than documented. The descriptions are the
 * interface — a model picks a tool by reading them and nothing else — so they
 * say what the tool answers and, where it matters, what it costs.
 *
 * Every read here is one the site already serves publicly and anonymously, so
 * no tool needs a key. The one write, `submit_feed`, carries the same per-IP
 * rate limit as the form.
 */

/** How much extracted article text one `read_post` call may return. */
const ARTICLE_LIMIT = 24_000;

/**
 * Feeds one `submit_feed` call will resolve before queueing the rest.
 *
 * One, matching the form, and for the same reason: a resolve is an outbound
 * fetch — up to eleven of them sequentially at a fifteen-second timeout — so
 * twenty of them was a tool call that could run for minutes and time out with
 * nothing to show. A list is queued instead and the caller is handed the status
 * URL it already returns. A single URL still resolves, so an agent submitting
 * one blog gets its slug back in the same call.
 */
const SUBMIT_INLINE_LIMIT = 1;

/** Submissions allowed per IP per hour, matching /api/submit. */
const SUBMIT_RATE_LIMIT = 20;

/**
 * @typedef {object} ToolContext
 * @property {(name: string) => string|null} header reads one HTTP request header
 */

/**
 * @typedef {object} Tool
 * @property {string} name
 * @property {string} title
 * @property {string} description
 * @property {object} inputSchema
 * @property {object} annotations
 * @property {(args: any, ctx: ToolContext) => Promise<unknown>} run
 */

/** @type {Tool[]} */
export const TOOLS = [
  {
    name: 'search',
    title: 'Search the directory',
    description:
      'Full-text search across every post and blog in the directory. Returns matching blogs and matching individual posts, each with the identifiers read_post needs. Use mode="any" to match any one of the terms rather than all of them — useful when a thing goes by several names. The directory is mostly blogs, so the best-ranked results for anything are usually blog posts: every reply counts the whole match set by category under `categories`, and `kind` asks for one of them — the podcast episodes on a subject rather than the writing.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for.' },
        kind: {
          type: 'string',
          enum: q.KINDS,
          description:
            'Only results from feeds of this category. Omit for all of them, and read `categories` in the reply to see what the other kinds hold.',
        },
        mode: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'Require every term (default) or any one of them.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Results of each kind. Default 30.',
        },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const query = String(args?.query ?? '').trim();
      if (!query) throw invalid('query is required');

      const mode = args?.mode === 'any' ? 'any' : 'all';
      const limit = bounded(args?.limit, 30, 1, 100);
      const kinds = q.normalizeKinds(args?.kind);
      const client = db();

      const [blogs, posts, counts] = await Promise.all([
        q.searchFeeds(client, query, limit, mode, kinds),
        q.searchItems(client, query, limit, mode, kinds),
        q.searchKindCounts(client, query, mode),
      ]);

      return {
        query,
        mode,
        kind: kinds?.[0] ?? null,
        // Both halves of the match set, by category, counted in full rather
        // than over the page of results above — which is what makes this worth
        // returning: it is the only thing in the reply that knows about the
        // episodes and tracks the ranking pushed off the end.
        categories: q.KINDS.map((kind) => ({
          kind,
          posts: counts.posts[kind] ?? 0,
          feeds: counts.feeds[kind] ?? 0,
        })).filter((row) => row.posts > 0 || row.feeds > 0),
        blogs: blogs.map((b) => ({
          slug: b.slug,
          title: b.title,
          description: b.description,
          category: b.category,
          page: `${siteUrl()}/${b.slug}`,
        })),
        posts: posts.map((p) => ({ ...post(p), category: p.category ?? null })),
      };
    },
  },

  {
    name: 'list_feeds',
    title: 'List feeds',
    description:
      'Page through the whole directory, newest first. Narrow to one category with kind: blog, news, podcast, music, video, comic, live or reel. The category is decided from the feed document on every crawl, never from what the submitter claimed.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: q.KINDS,
          description: 'Only feeds of this category. Omit for all of them.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
        offset: { type: 'integer', minimum: 0, description: 'Default 0.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const kind = q.normalizeKind(args?.kind);
      const limit = bounded(args?.limit, 50, 1, 200);
      const offset = Math.max(Number(args?.offset ?? 0) || 0, 0);
      const client = db();

      const [rows, total] = await Promise.all([
        q.listFeeds(client, { limit, offset, kind }),
        q.countFeeds(client, false, kind),
      ]);

      return {
        total,
        limit,
        offset,
        kind,
        kinds: q.KINDS,
        feeds: rows.map(feed),
      };
    },
  },

  {
    name: 'get_feed',
    title: 'Get one feed',
    description:
      "One blog or podcast: its metadata, who writes it, where it can be found elsewhere, the topics it is filed under — including the ones no other feed shares — and its recent posts. `authors` is people; `links` is the blog's own accounts, which is what an unsigned blog has instead. Each post carries the feed slug and guid that read_post takes. Use the slug from search or list_feeds, not the site's own URL.",
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: "The feed's slug in this directory." },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Posts. Default 50.' },
      },
      required: ['slug'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const slug = String(args?.slug ?? '').trim();
      if (!slug) throw invalid('slug is required');

      const client = db();
      const found = await q.feedBySlug(client, slug);
      if (!found) throw invalid(`no feed with slug '${slug}'`);

      const limit = bounded(args?.limit, 50, 1, 200);
      const [items, topics, credited, feedLinks] = await Promise.all([
        q.itemsForFeed(client, String(found.id), limit),
        q.keywordsForFeed(client, String(found.id), 25),
        people.authorsForFeed(client, String(found.id)),
        people.linksForFeed(client, String(found.id)),
      ]);

      return {
        ...feed(found),
        authors: credited.map(author),
        // Where the blog itself is, whoever writes it. On a blog with no
        // byline these are the only way to reach anybody, and roughly a third
        // of the small web publishes accounts without publishing a name.
        links: feedLinks,
        topics: topics.map((t) => ({
          slug: t.slug,
          keyword: t.keyword,
          // 'category' is the publisher's own tag; 'content' is a phrase
          // counted across the feed's writing.
          source: t.source,
          strength: Number(t.count ?? 0),
        })),
        posts: items.map((i) => post({ ...i, feed_slug: found.slug, feed_title: found.title })),
      };
    },
  },

  {
    name: 'list_topics',
    title: 'List topics',
    description:
      'What the directory covers, by how many feeds cover it. Pass query to search the index instead of paging it. Only subjects at least two feeds share are indexed — a topic one blog uses is that blog\'s own vocabulary, and lives on its page instead. Raise min to find the well-covered subjects.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Search the topic index. A phrase works as well as a slug — "quantum physics" and "quantum-physics" are the same search. Matches are ranked: the exact topic, then topics starting with the term, then topics containing it.',
        },
        min: {
          type: 'integer',
          minimum: 2,
          maximum: 100,
          description: 'Only topics at least this many feeds cover. Default 2.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 100.' },
        offset: { type: 'integer', minimum: 0, description: 'Default 0.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const minFeeds = bounded(args?.min, 2, 2, 100);
      const limit = bounded(args?.limit, 100, 1, 500);
      const offset = Math.max(Number(args?.offset ?? 0) || 0, 0);
      const query = typeof args?.query === 'string' ? args.query.trim() || null : null;
      const client = db();

      const [rows, total] = await Promise.all([
        q.listTopics(client, { limit, offset, minFeeds, query }),
        q.countTopics(client, minFeeds, query),
      ]);

      return {
        total,
        query,
        limit,
        offset,
        min: minFeeds,
        topics: rows.map((t) => ({
          slug: t.slug,
          keyword: t.keyword,
          feedCount: Number(t.feed_count ?? 0),
          page: `${siteUrl()}/topics/${encodeURIComponent(String(t.slug))}`,
          // The subscription list, so an agent that found a subject can hand
          // the feeds to a reader without a second round trip.
          opml: `${siteUrl()}/opml?topic=${encodeURIComponent(String(t.slug))}`,
        })),
      };
    },
  },

  {
    name: 'get_topic',
    title: 'Feeds covering a topic',
    description:
      'Every feed filed under one topic. The keyword is normalised, so "Home Lab", "home lab" and "home-lab" all reach the same topic and you can pass a phrase you read anywhere. Each feed says whether it landed here from the publisher\'s own tag or from a phrase counted across its writing. A comma-separated list ("business, saas, crypto", up to 10) returns the union: every feed filed under any of them, each once, with `topics` naming the known ones and `unknown` the rest.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: {
          type: 'string',
          description: 'The topic, in any spelling — or several, separated by commas.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 100.' },
        offset: { type: 'integer', minimum: 0, description: 'Default 0.' },
      },
      required: ['keyword'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const topic = await mcpTopic(args?.keyword);

      const limit = bounded(args?.limit, 100, 1, 500);
      const offset = Math.max(Number(args?.offset ?? 0) || 0, 0);
      const rows = await q.feedsForTopic(db(), topicQueryArg(topic), { limit, offset });

      return {
        slug: topic.slug,
        keyword: topic.keyword,
        total: topic.feedCount,
        ...topicSetFields(topic),
        limit,
        offset,
        page: `${siteUrl()}/topics/${topicSegment(topic.slug)}`,
        feeds: rows.map((f) => ({
          ...feed(f),
          source: f.source,
          strength: Number(f.count ?? 0),
          ...(topic.multi ? { topics: String(f.topics ?? '').split(',').filter(Boolean) } : {}),
        })),
      };
    },
  },

  {
    name: 'topic_posts',
    title: 'Recent posts on a topic',
    description:
      'What the feeds covering a topic have actually published lately, newest first — the river rather than the roster. Note the difference from get_topic, which lists who covers the subject; this lists what they wrote. Drawn from the feeds most strongly filed under the topic, so a very broad keyword is a sample rather than a census. A comma-separated list ("business, saas, crypto", up to 10) is one river across all of them.',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: {
          type: 'string',
          description: 'The topic, in any spelling — or several, separated by commas.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
      },
      required: ['keyword'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const topic = await mcpTopic(args?.keyword);

      const limit = bounded(args?.limit, 50, 1, 200);
      const rows = await q.itemsForTopic(db(), topicQueryArg(topic), { limit });

      return {
        slug: topic.slug,
        keyword: topic.keyword,
        ...topicSetFields(topic),
        limit,
        feed: `${siteUrl()}/topics/${topicSegment(topic.slug)}.rss`,
        posts: rows.map(post),
      };
    },
  },

  {
    name: 'read_post',
    title: 'Read a post',
    description:
      "The full text of one post, extracted from the publisher's own page and returned as prose. Takes the feed slug and post guid that search, get_feed and topic_posts return. The first reader pays for the fetch and everyone after them reads it out of the database, so the publisher is asked once rather than once per view. A post behind a paywall, on a site that is down, or by a publisher who asked not to be redistributed (reason publisher-opt-out) comes back with the feed's summary and a reason instead — never an error.",
    inputSchema: {
      type: 'object',
      properties: {
        feed: { type: 'string', description: "The feed's slug." },
        guid: { type: 'string', description: "The post's guid, as returned by the other tools." },
      },
      required: ['feed', 'guid'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const slug = String(args?.feed ?? '').trim();
      const guid = String(args?.guid ?? '').trim();
      if (!slug || !guid) throw invalid('feed and guid are both required');

      const client = db();
      const found = await q.feedBySlug(client, slug);
      if (!found) throw invalid(`no feed with slug '${slug}'`);

      const item = await q.itemByGuid(client, String(found.id), guid);
      if (!item) throw invalid(`no post with guid '${guid}' in '${slug}'`);

      // A publisher opted out of the corpus gets no text handed to an agent:
      // `reason` says so and `url` is where to read them.
      const optOut = Number(found.dataset_opt_out ?? 0) === 1;
      const view = await readerView({
        itemId: String(item.id),
        url: item.url ?? null,
        optOut,
      });
      const body = clip(plainText(view.article?.html ?? ''), ARTICLE_LIMIT);

      return {
        ...post({ ...item, feed_slug: found.slug, feed_title: found.title }),
        // Why the text is or is not here, in the reader's own vocabulary:
        // 'extracted' means we read the page, 'frameable' means the publisher
        // allows embedding and we did not need to, and anything else is the
        // refusal or failure that stopped us.
        // An opted-out publisher's page can still be frameable, and readerView then
        // reports the frame probe's verdict ('no-policy'); the agent is owed the
        // reason the tool description promises.
        reason: optOut ? OPTED_OUT : view.reason,
        byline: view.article?.byline ?? null,
        siteName: view.article?.siteName ?? null,
        text: body.text || null,
        truncated: body.truncated,
      };
    },
  },

  {
    name: 'random_feed',
    title: 'A blog at random',
    description:
      'One feed from the directory, chosen at random, with its recent posts. The web without a ranking function: what is here rather than what is popular.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run() {
      const client = db();
      const slug = await q.randomSlug(client);
      if (!slug) throw invalid('the directory is empty');

      const found = await q.feedBySlug(client, String(slug));
      const items = await q.itemsForFeed(client, String(found.id), 10);

      return {
        ...feed(found),
        posts: items.map((i) => post({ ...i, feed_slug: found.slug, feed_title: found.title })),
      };
    },
  },

  {
    name: 'list_authors',
    title: 'List the people behind the feeds',
    description:
      "The directory's authors and where else they publish — their own sites, Mastodon and Bluesky accounts, GitHub, links pages. Every link was published by the author on their own site as a rel=\"me\" claim, an h-card or JSON-LD; nothing is scraped from a platform or bought. Filter with network to find only people reachable a given way (email, fediverse, bluesky, github, website, linktree), or query to search names. Role mailboxes like info@ are never returned: they are dropped at extraction, so an address here belongs to a person.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search names.' },
        network: {
          type: 'string',
          description: 'Only people with a link on this network, e.g. "email" or "fediverse".',
        },
        minConfidence: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description:
            'How sure the attribution must be, 0 to 1. Default 0.6, which is what the site itself publishes. Lower it for the long tail, and expect some of it to be wrong.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
        offset: { type: 'integer', minimum: 0, description: 'Default 0.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const client = db();
      const limit = bounded(args?.limit, 50, 1, 200);
      const offset = Math.max(Number(args?.offset ?? 0) || 0, 0);
      const minConfidence = boundedFloat(args?.minConfidence, 0.6, 0, 1);

      const [rows, stats] = await Promise.all([
        people.listAuthors(client, {
          limit,
          offset,
          minConfidence,
          network: String(args?.network ?? '').trim(),
          query: String(args?.query ?? '').trim(),
        }),
        people.authorStats(client, { minConfidence }),
      ]);

      return {
        // Said up front, because the honest answer to "who writes the small
        // web" is that we know for a fraction of it so far and the pass is
        // still walking. A count without that context reads as the whole.
        known: stats.authors,
        reachable: stats.reachable,
        feedsChecked: stats.feedsChecked,
        // Blogs with an account but no byline. Their links are on the feed,
        // via get_feed, because there is no person to file them under.
        feedsWithLinks: stats.feedsWithLinks,
        authors: rows.map(author),
      };
    },
  },

  {
    name: 'get_author',
    title: 'Get one author',
    description:
      'One person: where to find them, and everything in the directory they publish. The feed list is what settles whether two people with the same name are the same person.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: "The author's slug in this directory." },
      },
      required: ['slug'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const slug = String(args?.slug ?? '').trim();
      if (!slug) throw invalid('slug is required');

      const found = await people.authorBySlug(db(), slug);
      if (!found) throw invalid(`no author with slug '${slug}'`);

      return {
        ...author(found),
        feeds: (found.feeds ?? []).map((f) => ({
          slug: f.slug,
          title: f.title,
          kind: f.kind,
          // 'owner' publishes it; 'author' writes in it.
          role: f.role,
          itemCount: Number(f.item_count ?? 0),
          page: `${siteUrl()}/${f.slug}`,
        })),
      };
    },
  },

  {
    name: 'get_openprofile',
    title: "One author's OpenProfile.md",
    description:
      "The person as a portable profile file (logicsrc.com/openprofile): identity block, Accounts, Topics, a Broadcast section (logicsrc.com/openbroadcast) for every show they publish, corrected by the person once they have claimed it. Returns the Markdown and the parsed sections. Pass either the author's slug or a feed URL; with a feed URL you get the profile of the feed's owner.",
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: "The author's slug in this directory." },
        feed: { type: 'string', description: 'A feed URL; the owner of that feed is looked up.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const slug = await profileSlug(args);
      const loaded = await loadAuthorProfile(slug);
      if (!loaded) throw invalid(`no author with slug '${slug}'`);
      if (loaded.profile && !loaded.profile.public) throw invalid(`the profile of '${slug}' is not public`);
      return profileShape(loaded);
    },
  },

  {
    name: 'update_openprofile',
    title: "Correct an author's OpenProfile.md",
    description:
      "Edit a profile you have claimed. Send the whole file as `markdown` (everything in it becomes your word; a section you leave out is dropped) or a patch: `headline`, `identity` {Key: value, or null to remove}, `sections` {name: Markdown body, or null to drop}, `public`. Sections you do not mention stay as generated. Needs a credential in the Authorization header: one of your rssamplifier API keys, or an OpenAccess bearer for `openprofile:edit` (openaccess.logicsrc.com). Claim first with claim_openprofile.",
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: "The author's slug." },
        markdown: { type: 'string', description: 'The whole OpenProfile.md, replacing every section.' },
        name: { type: 'string' },
        headline: { type: 'string' },
        prose: { type: 'string' },
        identity: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
        sections: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
        public: { type: 'boolean', description: 'false hides the file; the author page stays.' },
      },
      required: ['slug'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, ctx) {
      const slug = String(args?.slug ?? '').trim().toLowerCase();
      if (!slug) throw invalid('slug is required');
      const loaded = await loadAuthorProfile(slug);
      if (!loaded) throw invalid(`no author with slug '${slug}'`);

      const caller = await callerOf(requestFrom(ctx), { user: async () => null });
      if (!caller.kind) throw invalid('send an API key or an OpenAccess bearer in the Authorization header');
      if (!isOwner(caller, loaded.profile)) {
        throw invalid(loaded.profile?.claimed_at ? 'you are not the owner of this profile' : 'unclaimed: call claim_openprofile first');
      }

      const { slug: _s, ...body } = args ?? {};
      const next = overridesFromBody({
        contentType: 'application/json',
        text: JSON.stringify(body),
        existing: loaded.profile?.overrides ?? null,
        generated: loaded.generated,
      });
      if (next.error) throw invalid(next.error);

      await profileStore.saveProfile(db(), String(loaded.person.id), {
        overrides: next.overrides,
        ...(typeof next.public === 'boolean' ? { public: next.public } : {}),
      });
      const after = await loadAuthorProfile(slug);
      return { ok: true, ...profileShape(after ?? loaded) };
    },
  },

  {
    name: 'claim_openprofile',
    title: 'Claim an author profile as yourself',
    description:
      "Say that an author in this directory is you, so you can correct the profile. Verified on the spot, no reviewer: the email behind your credential matches the address the author published about themselves, or the author's own site links back at the profile with rel=\"openprofile\" or rel=\"me\". Needs a credential in the Authorization header: an rssamplifier API key, or an OpenAccess bearer for `openprofile:edit`.",
    inputSchema: {
      type: 'object',
      properties: { slug: { type: 'string', description: "The author's slug." } },
      required: ['slug'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(args, ctx) {
      const slug = String(args?.slug ?? '').trim().toLowerCase();
      if (!slug) throw invalid('slug is required');
      const client = db();
      const person = await people.authorBySlug(client, slug);
      if (!person) throw invalid(`no author with slug '${slug}'`);

      const caller = await callerOf(requestFrom(ctx), { user: async () => null });
      if (!caller.kind) throw invalid('send an API key or an OpenAccess bearer in the Authorization header');

      const profile = await profileStore.profileForAuthor(client, String(person.id));
      const base = siteUrl();
      const verdict = await claimVerdict({
        caller,
        person,
        profile,
        profileUrl: profileUrl(base, slug),
        pageUrl: `${base}/authors/${encodeURIComponent(slug)}`,
        admins: adminEmails(),
        fetchText: fetchPage,
      });
      if (!verdict.ok) throw invalid(verdict.error);

      const claimed = await profileStore.claimProfile(client, String(person.id), {
        userId: caller.userId,
        principal: caller.principal,
        method: verdict.method,
      });
      return { ok: true, slug, method: verdict.method, claimedAt: claimed.claimed_at, url: profileUrl(base, slug) };
    },
  },

  {
    name: 'directory_stats',
    title: 'Directory and crawler status',
    description:
      'How big the directory is, what it is made of, and whether the crawler is keeping up. `stale` is active feeds not read successfully in a day; `due` is a backlog that should drain within a tick or two. Answer this before concluding a feed is missing — it may simply not have been crawled yet.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run() {
      const client = db();
      const [stats, kinds] = await Promise.all([q.crawlStats(client), q.countFeedsByKind(client)]);
      return { ...stats, byKind: kinds };
    },
  },

  {
    name: 'trending_topics',
    title: 'What the open web is writing about more than last week',
    description:
      'Subjects English blogs and news sites used in headlines more than the week before, ranked. `count` is feeds, not posts, in a one in four sample, so it measures movement rather than coverage, and `prior_count` is the same figure for the week before. Updated daily. An empty list means the rollup has not got two days to compare yet.',
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'integer', minimum: 1, maximum: 14, description: 'Days per side of the comparison. Default 7.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run({ window = 7, limit = 50 } = {}) {
      const size = Math.min(14, Math.max(1, Math.round(Number(window)) || 7));
      const top = Math.min(200, Math.max(1, Math.round(Number(limit)) || 50));
      const result = await trends.trendingTerms(db(), { window: size, limit: top });
      return { window_days: size, generated_at: result.generatedAt, documents: result.feeds, topics: result.topics };
    },
  },

  {
    name: 'list_rings',
    title: 'List the webrings this site hosts',
    description:
      'The OpenWebring rings hosted here (logicsrc.com/openwebring): one per well-covered topic, each an ordered circular list of member sites with next, previous and random hops. Every entry carries the ring page, the ring file, an OPML of the members\' feeds, and how many members are listed and active. A member site may declare who makes it (human, ai or both); absent means it has not said.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run() {
      const base = siteUrl();
      const rings = await webrings.listRings(db());
      return {
        total: rings.length,
        host: `${base}/.well-known/openwebring.json`,
        rings: rings.map((ring) => ({ ...hostEntry({ base, ring }), active: ring.active_count })),
      };
    },
  },

  {
    name: 'get_ring',
    title: 'One webring and its members in order',
    description:
      "A ring's members in ring order, each with its site, feed, status (active, pending or inactive) and, where the site declared them, made_by and disclosure. The same document as /ring/<slug>/openwebring.json. Use ring_next to follow a hop rather than computing one from this list.",
    inputSchema: {
      type: 'object',
      properties: { slug: { type: 'string', description: 'The ring slug, from list_rings.' } },
      required: ['slug'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const slug = String(args?.slug ?? '').trim().toLowerCase();
      if (!slug) throw invalid('slug is required');
      const loaded = await loadRing(slug);
      if (!loaded) throw invalid(`no ring '${slug}': try list_rings`);
      const base = siteUrl();
      return {
        ...ringFile({ base, ring: loaded.ring, members: loaded.members }),
        active: loaded.ring.active_count,
        page: ringUrl(base, loaded.ring.slug),
        opml: `${ringUrl(base, loaded.ring.slug)}/opml`,
      };
    },
  },

  {
    name: 'ring_next',
    title: 'Follow a webring hop',
    description:
      'Which member a hop lands on, without following a redirect: the site after or before `from` in ring order, or a random one. `from` is a member site URL or its slug; omit it for a random active member. Pending and inactive members are listed by get_ring but skipped here, and the ring wraps around. Nothing is recorded about who asked.',
    inputSchema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'The ring slug, from list_rings.' },
        from: { type: 'string', description: 'The member site the reader is on: its URL or its slug.' },
        direction: {
          type: 'string',
          enum: ['next', 'previous', 'random'],
          description: 'Default next.',
        },
      },
      required: ['slug'],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const slug = String(args?.slug ?? '').trim().toLowerCase();
      if (!slug) throw invalid('slug is required');
      const loaded = await loadRing(slug);
      if (!loaded) throw invalid(`no ring '${slug}': try list_rings`);

      const direction = ['next', 'previous', 'random'].includes(args?.direction) ? args.direction : 'next';
      const fromRaw = String(args?.from ?? '').trim();
      // A slug has no dot and no slash; anything else is read as an address.
      const from = !fromRaw ? null : /^[a-z0-9_-]+$/i.test(fromRaw) ? { slug: fromRaw } : { url: fromRaw };
      const target = hop(loaded.members, direction, from);
      const base = siteUrl();

      return {
        ring: loaded.ring.slug,
        direction,
        from: fromRaw || null,
        member: target ? memberEntry(target) : null,
        url: target?.site_url ?? null,
        hop: hopUrl(base, loaded.ring.slug, direction, from && 'url' in from ? from.url : null),
      };
    },
  },

  {
    name: 'ring_embed',
    title: 'Footer snippet for webrings',
    description:
      'The copy-paste HTML a site puts in its footer to show it belongs to one or more webrings here: `<< Ring >>` per ring, previous / ring page / next, each hop measured from the member site given as `site` (its homepage). Returns a plain variant (bare links, the page styles them) and a styled one (inline styles), plus the raw links. No script, no images. Rings are slugs from list_rings.',
    inputSchema: {
      type: 'object',
      properties: {
        rings: { type: 'array', items: { type: 'string' }, description: 'Ring slugs, in the order the rows should appear.' },
        site: { type: 'string', description: "The member site's homepage, e.g. https://example.com/. Omit for a placeholder." },
        random: { type: 'boolean', description: 'Add the random-site link. Default false.' },
      },
      required: ['rings'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const slugs = [...new Set((Array.isArray(args?.rings) ? args.rings : [args?.rings]).map((s) => String(s ?? '').trim().toLowerCase()).filter(Boolean))];
      if (!slugs.length) throw invalid('rings is required: one or more slugs from list_rings');
      if (slugs.length > 10) throw invalid('at most 10 rings');
      const site = args?.site ? embedSite(args.site) : null;
      if (args?.site && !site) throw invalid(`'${args.site}' is not a usable homepage address`);
      const rings = [];
      for (const slug of slugs) {
        const loaded = await loadRing(slug);
        if (!loaded) throw invalid(`no ring '${slug}': try list_rings`);
        rings.push({ slug: loaded.ring.slug, title: loaded.ring.title });
      }
      return embedDocument({ base: siteUrl(), rings, site, random: Boolean(args?.random) });
    },
  },

  {
    name: 'get_newsletter',
    title: 'The weekly digest',
    description:
      "RSSAmp's weekly email: when it goes (day and hour, UTC), the next send, how many accounts are on it, and the latest issue as sent (subject and text). Every account is on it unless it opted out.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run() {
      return newsletterStatus();
    },
  },

  {
    name: 'newsletter_preview',
    title: "Preview this week's digest",
    description:
      "This week's digest as it would be built right now from the directory: new feeds, posts from the most-followed blogs, liked posts, webring activity. Read-only: nothing is stored or sent. `issue` is null when there is nothing to say yet.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run() {
      return { issue: await newsletterPreview() };
    },
  },

  // The name, description, schema and annotations are the shared contract's,
  // so an agent that learned submit_feed on p0dcasters.com finds the same tool
  // here. Only `run` is this directory's: the ledger, the express lane and
  // the status page are its own.
  withEmail(submitFeedTool({
    directory: 'RSSAmp',
    maxUrls: 200,
    async run(args, ctx) {
      const urls = (Array.isArray(args?.urls) ? args.urls : [args?.urls])
        .map((u) => String(u ?? '').trim())
        .filter(Boolean);

      if (urls.length === 0) throw invalid('urls is required');

      const client = db();

      // Same per-IP ledger the form writes to, so an agent and a browser share
      // one budget rather than the agent having a private one.
      const ip = clientIp({ headers: { get: (name) => ctx.header(name) ?? null } }) || null;
      const ipHash = hashIp(ip, process.env['IP_HASH_SALT']);

      // The same rule as the form: a contact address, unless an API key says
      // which account this is (see lib/submitter.js).
      const submitter = await resolveSubmitter({
        email: args?.email,
        ip,
        token: ctx.header(INTERNAL_TOKEN_HEADER) ?? null,
        caller: () => callerOf(requestFrom(ctx), { user: async () => null }),
      });
      if (!submitter.ok) {
        throw invalid(`${EMAIL_REQUIRED}: pass "email", the address we write to when the feeds are listed`);
      }

      if (ipHash && (await q.submissionCount(client, ipHash)) >= SUBMIT_RATE_LIMIT) {
        throw invalid('rate limited — try again in an hour');
      }

      const submissionId = newId();
      await q.insertSubmission(client, {
        id: submissionId,
        kind: urls.length > 1 ? 'list' : 'url',
        raw_input: clampRawInput(urls.join('\n')),
        ip_hash: ipHash,
        user_agent: ctx.header('user-agent')?.slice(0, 300) ?? null,
      });

      const result = await submitCatalogue(
        client,
        urls.map((url) => ({ url })),
        {
          submissionId,
          inlineLimit: urls.length === 1 ? SUBMIT_INLINE_LIMIT : 0,
          // A hand-written tool call is the same population as a hand-typed
          // paste, so it gets the same express lane and the same bound. The
          // tool accepts up to 200 URLs, which is past EXPRESS_MAX, so this
          // is a real test rather than a formality.
          priority: urls.length <= EXPRESS_MAX ? 1 : 0,
        },
      );

      await q.completeSubmission(client, submissionId, {
        accepted_count: result.accepted.length,
        rejected_count: result.rejected.length,
        queued_count: result.queued,
        notify_email: submitter.email,
        errors: result.rejected,
        accepted: result.accepted,
        already_listed: result.skipped ?? 0,
      });

      return {
        ok: result.accepted.length > 0 || result.queued > 0,
        accepted: result.accepted.map((a) => ({
          slug: a.slug,
          existing: a.existing,
          page: `${siteUrl()}/${a.slug}`,
        })),
        rejected: result.rejected,
        queued: result.queued,
        total: result.total,
        statusUrl: `${siteUrl()}/submissions/${submissionId}`,
        notify: Boolean(submitter.email),
      };
    },
  })),

  // Account tools: an API key in the Authorization header.
  ...WEBHOOK_TOOLS,
];

/** @type {Map<string, Tool>} */
export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/**
 * A tool as `tools/list` describes it.
 *
 * @param {Tool} tool
 * @returns {object}
 */
export function describe(tool) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { title: tool.title, ...tool.annotations },
  };
}

/**
 * A feed row, in the shape every tool returns it.
 *
 * @param {any} f
 * @returns {object}
 */
function feed(f) {
  const fresh = freshness(f, f.last_published_at);

  return {
    slug: f.slug,
    title: f.title,
    description: f.description,
    siteUrl: f.site_url,
    feedUrl: f.feed_url,
    language: f.language,
    kind: f.category,
    itemCount: f.item_count,
    status: f.status,
    lastSuccessAt: f.last_success_at,

    // Whether this feed is worth trusting, answered rather than implied.
    //
    // `lastSuccessAt` was already here and on its own it is not enough: it is a
    // raw instant, and every caller has to invent the same interpretation of it
    // — against a schedule it cannot see, since a monthly blog read a week ago
    // is as current as a news site read an hour ago. Worse, it says nothing at
    // all about the question that actually bites, which is whether the
    // publisher is still publishing. Sampling production, 15.8% of active feeds
    // had published nothing in over two years, and an agent quoting one of them
    // as current is the silent failure this directory most needs to avoid.
    //
    // So the interpretation is made here, once, by the service that knows the
    // schedule. `freshness` is 'live' | 'dormant' | 'overdue' | 'failing' |
    // 'unread'; the timestamps stay alongside it so a caller that disagrees
    // with the judgement can make its own.
    freshness: fresh.state,
    lastPublishedAt: fresh.publishedAt,
    nextCheckAt: fresh.nextCheckAt,
    freshnessNote: fresh.note,

    page: `${siteUrl()}/${f.slug}`,
  };
}

/**
 * An author row, in the shape every tool returns it.
 *
 * `source` and `confidence` ride along rather than being flattened away
 * because the caller is usually deciding whether to act on this — and "we read
 * it off a rel=me link on their own site" and "we saw the icon in a footer"
 * are not the same claim, however similar the two rows look.
 *
 * @param {any} a
 * @returns {object}
 */
function author(a) {
  return {
    slug: a.slug,
    name: a.name,
    bio: a.bio,
    site: a.site_url,
    email: a.email,
    role: a.role,
    confidence: Number(a.confidence ?? 0),
    page: `${siteUrl()}/authors/${a.slug}`,
    openprofile: profileUrl(siteUrl(), String(a.slug)),
    links: (a.links ?? []).map((l) => ({
      network: l.network,
      url: l.url,
      handle: l.handle,
      source: l.source,
      verified: l.verified,
    })),
  };
}

/**
 * A post row, in the shape every tool returns it.
 *
 * `feed` and `guid` travel together on purpose: they are exactly the pair
 * `read_post` takes, so an agent never has to construct an identifier or parse
 * one out of a URL.
 *
 * @param {any} i
 * @returns {object}
 */
function post(i) {
  return {
    title: i.title,
    url: i.url,
    summary: i.summary,
    author: i.author,
    publishedAt: i.published_at,
    feed: i.feed_slug,
    feedTitle: i.feed_title,
    guid: i.guid,
    audioUrl: i.audio_url ?? null,
    // What the publisher declared as the post's picture. An agent building a
    // page out of these answers has no other way to get one, and the field is
    // null far less often than it used to be.
    imageUrl: i.image_url ?? null,
  };
}

/**
 * @param {unknown} raw
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function bounded(raw, fallback, min, max) {
  const n = Number(raw ?? fallback) || fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

/**
 * The same, for an argument that is a fraction rather than a count.
 *
 * `bounded` truncates, which is right for a limit and wrong for a confidence:
 * it would quietly turn 0.6 into 0 and hand back the whole long tail to a
 * caller who asked for the opposite.
 *
 * @param {unknown} raw
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function boundedFloat(raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/**
 * The topic a tool's `keyword` names: one, in any spelling, or a comma list.
 *
 * A keyword without a comma resolves exactly as before (topicSlug, then
 * topicBySlug). A list goes through the same resolver the pages and the JSON
 * endpoint use, so `get_topic` with "business, saas" is /api/topics/business,saas.
 *
 * @param {unknown} keyword
 * @returns {Promise<import('../topicSet.js').ResolvedTopic>}
 */
async function mcpTopic(keyword) {
  const raw = String(keyword ?? '');

  if (!raw.includes(',')) {
    const slug = topicSlug(raw);
    if (!slug) throw invalid('keyword is required');
    const topic = await q.topicBySlug(db(), slug);
    if (!topic) throw invalid(`no topic '${raw}' — try list_topics or search`);
    return topic;
  }

  const found = await resolveTopics(db(), encodeURIComponent(raw));
  if (found.error === 'too-many') throw invalid(`at most ${found.max} topics at once`);
  if (!found.topic) throw invalid(`no topic in '${raw}' — try list_topics or search`);
  return found.topic;
}

/**
 * The fields a combined topic adds to a tool's answer; nothing for one topic.
 *
 * @param {import('../topicSet.js').ResolvedTopic} topic
 * @returns {Record<string, unknown>}
 */
function topicSetFields(topic) {
  if (!topic.multi) return {};
  return {
    topics: (topic.topics ?? []).map((t) => ({
      slug: t.slug,
      keyword: t.keyword,
      feedCount: t.feedCount,
      page: `${siteUrl()}/topics/${encodeURIComponent(t.slug)}`,
    })),
    unknown: topic.unknown ?? [],
  };
}

/**
 * The shared submit_feed contract plus this directory's one extra field.
 *
 * The package's schema (`@profullstack/submit-feed` 0.1.3) knows only `urls`.
 * RSSAmp asks for a contact address as well, so it is added here rather than
 * republishing the package for every directory that speaks it.
 *
 * @template {{ inputSchema: any, description: string }} T
 * @param {T} tool
 * @returns {T}
 */
function withEmail(tool) {
  return {
    ...tool,
    description: `${tool.description} Pass "email": we write once when the feeds are listed (or say why not). Not needed with an API key.`,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        email: {
          type: 'string',
          format: 'email',
          description: 'Where to send one note when the feeds are listed, or why they could not be. Required unless the call carries an API key.',
        },
      },
      required: [...new Set([...(tool.inputSchema.required ?? []), 'email'])],
    },
  };
}

/**
 * A failure the caller can fix, as opposed to one we should be told about.
 *
 * Thrown rather than returned so that a handler reads as a straight line; the
 * dispatcher turns it into a tool result with `isError`, which is what the
 * protocol wants for "the tool ran and could not do it" — a JSON-RPC error is
 * reserved for "the tool could not be run at all".
 *
 * @param {string} message
 * @returns {Error & { toolError?: true }}
 */
function invalid(message) {
  const err = /** @type {Error & { toolError?: true }} */ (new Error(message));
  err.toolError = true;
  return err;
}

/**
 * A Request the profile auth can read, from the tool context's headers.
 *
 * @param {ToolContext} ctx
 * @returns {Request}
 */
function requestFrom(ctx) {
  const headers = new Headers();
  const auth = ctx?.header?.('authorization');
  if (auth) headers.set('authorization', auth);
  return new Request('http://mcp.local/', { headers });
}

/**
 * The slug an OpenProfile tool was asked about: given, or looked up from a
 * feed URL (its owner, else its first credited author).
 *
 * @param {any} args
 * @returns {Promise<string>}
 */
async function profileSlug(args) {
  const slug = String(args?.slug ?? '').trim().toLowerCase();
  if (slug) return slug;
  const feedUrl = String(args?.feed ?? '').trim();
  if (!feedUrl) throw invalid('slug or feed is required');
  const feed = await q.feedByUrl(db(), feedUrl);
  if (!feed) throw invalid(`no feed with url '${feedUrl}' in the directory`);
  const credited = await people.authorsForFeed(db(), String(feed.id));
  if (!credited[0]) throw invalid(`nobody is credited on '${feedUrl}' yet`);
  return String(credited[0].slug);
}

/**
 * A loaded profile, in the shape the profile tools return.
 *
 * @param {NonNullable<Awaited<ReturnType<typeof loadAuthorProfile>>>} loaded
 * @returns {object}
 */
function profileShape(loaded) {
  return {
    slug: String(loaded.person.slug),
    url: loaded.url,
    page: loaded.page,
    claimed: Boolean(loaded.profile?.claimed_at),
    public: loaded.profile?.public ?? true,
    name: loaded.doc.name,
    identity: Object.fromEntries(loaded.doc.identity.map((e) => [e.key, e.value])),
    headline: loaded.doc.headline,
    sections: loaded.doc.sections.map((s) => ({ title: s.title, name: s.name, body: s.body })),
    markdown: loaded.markdown,
  };
}
