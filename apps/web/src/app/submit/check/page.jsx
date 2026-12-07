import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { checkSubmission } from '@rssamplifier/ingest';
import { explainError } from '@profullstack/submit-feed/core';
import { clientIp } from '@profullstack/x402-gateway/edge';

import { db, siteUrl } from '../../../lib/db.js';
import { currentUser } from '../../../lib/auth.js';
import { consume } from '../../../lib/ratelimit.js';
import { clamp, plainText } from '../../../lib/share.js';
import Share from '../../Share.jsx';
import ShareRow from '../../ShareRow.jsx';
import Steps from '../Steps.jsx';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Check a feed before adding it',
  robots: { index: false, follow: false },
};

/**
 * Checks per address per hour.
 *
 * A check fetches somebody else's page on a GET, so it is bounded like the
 * submit endpoint is, a little more loosely because a person may try a few
 * addresses before one works. Per worker process, which is close enough for a
 * guard whose job is only to stop a loop.
 */
const CHECK_HOURLY = 60;

/** Kind words as a reader would say them. */
const KIND_WORDS = {
  blog: 'Blog',
  news: 'News',
  podcast: 'Podcast',
  music: 'Music',
  video: 'Video',
  live: 'Live stream',
  comic: 'Comic',
  social: 'Social source',
};

/**
 * Steps two and three of the guided add: what the directory makes of the
 * address, then the details it would list, with the add button under them.
 *
 * Nothing is stored here. The button posts the ordinary `/api/submit` form, so
 * every rule the submit applies still applies, and the result lands on the
 * live step.
 *
 * @param {{ searchParams: Promise<{ url?: string }> }} props
 */
export default async function CheckPage({ searchParams }) {
  const params = await searchParams;
  const input = String(params.url ?? '').trim();
  if (!input) redirect('/submit');

  const ip = clientIp(new Request('http://local/', { headers: await headers() })) || 'unknown';
  const verdict = consume(`submit-check:${ip}`, CHECK_HOURLY);

  if (!verdict.ok) {
    return (
      <>
        <h1>Submit a blog</h1>
        <Steps current="check" />
        <p className="notice">
          That is a lot of checks from here in one hour. Try again in{' '}
          {Math.ceil(verdict.retryAfter / 60)} minutes, or paste the addresses into the list on the{' '}
          <a href="/submit">submit page</a>.
        </p>
      </>
    );
  }

  const result = await checkSubmission(db(), input).catch(() => ({
    ok: /** @type {const} */ (false),
    url: input,
    error: 'fetch-failed',
  }));

  if (!result.ok) {
    return (
      <>
        <h1>Submit a blog</h1>
        <Steps current="check" />
        <section className="guided-panel" aria-labelledby="check-h">
          <h2 id="check-h">Check</h2>
          <p className="notice">
            {explainError(result.error)} Check the address, or paste the feed or playlist link
            directly.
          </p>
          <RetryForm value={input} />
        </section>
      </>
    );
  }

  const { feed, existing } = result;
  const title = plainText(feed.title) || hostOf(feed.siteUrl ?? feed.feedUrl);

  // Already in the directory: nothing to add, so straight to the live step.
  if (existing) {
    const pageUrl = `${siteUrl()}${existing.path}`;
    return (
      <>
        <h1>Already listed</h1>
        <Steps current="live" />
        <section className="guided-panel" aria-labelledby="live-h">
          <h2 id="live-h">Live</h2>
          <p>
            <strong>{plainText(existing.title) || title}</strong> is already in the directory at{' '}
            <a href={existing.path}>{pageUrl}</a>.
          </p>
          <div className="detail-actions">
            <Share url={pageUrl} title={title} />
          </div>
          <ShareRow url={pageUrl} title={plainText(existing.title) || title} />
        </section>
      </>
    );
  }

  const user = await currentUser();
  const description = clamp(plainText(feed.description), 400);
  const kind = KIND_WORDS[/** @type {keyof typeof KIND_WORDS} */ (feed.kind)] ?? (feed.kind || 'Feed');

  return (
    <>
      <h1>Submit a blog</h1>
      <Steps current="review" />

      <section className="guided-panel" aria-labelledby="check-h">
        <h2 id="check-h">Check</h2>
        <ul className="guided-checks">
          {result.source === 'social' ? (
            <li>
              Recognised as a {kind.toLowerCase()}. It is collected on the next crawl after you add
              it.
            </li>
          ) : result.source === 'scraped' ? (
            <li>
              No feed published there, so the directory will build one from the page&apos;s list of
              posts.
            </li>
          ) : (
            <li>
              Feed found: <code>{feed.feedUrl}</code>
            </li>
          )}
          <li>Not in the directory yet.</li>
          {result.source !== 'social' && (
            <li>
              {feed.itemCount} {feed.itemCount === 1 ? 'post' : 'posts'} in the feed
              {feed.newestAt ? `, newest ${feed.newestAt.slice(0, 10)}` : ''}.
            </li>
          )}
        </ul>

        {result.items.length > 0 && (
          <>
            <p className="eyebrow">Latest in the feed</p>
            <ul className="guided-preview">
              {result.items.map((item, i) => (
                <li key={`${item.url}-${i}`}>
                  {/^https?:\/\//i.test(item.url) ? (
                    <a href={item.url} rel="noopener nofollow ugc" target="_blank">
                      {plainText(item.title) || item.url}
                    </a>
                  ) : (
                    plainText(item.title) || 'Untitled'
                  )}
                  {item.publishedAt ? (
                    <span className="hint"> · {item.publishedAt.slice(0, 10)}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="guided-panel" aria-labelledby="review-h">
        <h2 id="review-h">Review</h2>
        <dl className="guided-review">
          <dt>Title</dt>
          <dd>{title}</dd>
          {description && (
            <>
              <dt>Description</dt>
              <dd>{description}</dd>
            </>
          )}
          <dt>Type</dt>
          <dd>{kind}</dd>
          {feed.siteUrl && (
            <>
              <dt>Website</dt>
              <dd>
                <code>{feed.siteUrl}</code>
              </dd>
            </>
          )}
          {feed.language && (
            <>
              <dt>Language</dt>
              <dd>{feed.language}</dd>
            </>
          )}
        </dl>
        <p className="hint">
          The title, description and topics are read from the feed itself on every crawl, so anyone
          can add a feed but nobody can relabel one. To change them, change the feed and the next
          crawl picks it up.
        </p>

        <form className="submit-box" action="/api/submit" method="post">
          <input type="hidden" name="input" value={result.submitAs} />
          <input type="hidden" name="then" value="live" />
          <input
            type="email"
            name="email"
            autoComplete="email"
            required={!user}
            placeholder={
              user
                ? 'Email for the note when it is listed (default: your account address)'
                : 'you@example.com (required: we email you once when it is listed)'
            }
            aria-label="Your email, for one note when your feed is listed"
          />
          <div className="submit-actions">
            <button type="submit">Add to the directory</button>
            <a className="hint" href={`/submit?url=${encodeURIComponent(input)}`}>
              Use a different address
            </a>
          </div>
        </form>
      </section>
    </>
  );
}

/**
 * Step one again, with what they typed still in it.
 *
 * @param {{ value: string }} props
 */
function RetryForm({ value }) {
  return (
    <form className="submit-box guided-form" action="/submit/check" method="get">
      <input
        type="text"
        name="url"
        inputMode="url"
        defaultValue={value}
        aria-label="Website or feed address"
        required
      />
      <div className="submit-actions">
        <button type="submit">Check again</button>
      </div>
    </form>
  );
}

/**
 * @param {string|null} url
 * @returns {string}
 */
function hostOf(url) {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, '');
  } catch {
    return String(url ?? '');
  }
}
