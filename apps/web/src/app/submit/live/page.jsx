import { notFound } from 'next/navigation';
import { q, webrings } from '@rssamplifier/db';
import { socialDisplayTitle, socialPathFor } from '@rssamplifier/social';

import { db, siteUrl } from '../../../lib/db.js';
import { embedSite } from '../../../lib/ringEmbed.js';
import { plainText } from '../../../lib/share.js';
import { pageParam } from '../../../lib/pageParam.js';
import RingEmbedPanel from '../../ring/RingEmbedPanel.jsx';
import Share from '../../Share.jsx';
import ShareRow from '../../ShareRow.jsx';
import Steps from '../Steps.jsx';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Your feed is in the directory',
  robots: { index: false, follow: false },
};

/**
 * The last two steps of the guided add: the webring row a member can put in
 * its footer (the badge, and optional), and the live page with its share links.
 *
 * Read-only. It looks the feed up by slug and shows what anybody could already
 * see on the feed's own page, so there is nothing here to guard beyond a slug
 * that does not exist.
 *
 * @param {{ searchParams: Promise<{ feed?: string|string[], site?: string|string[] }> }} props
 */
export default async function LivePage({ searchParams }) {
  const params = await searchParams;
  const slug = pageParam(Array.isArray(params.feed) ? params.feed[0] : params.feed);
  if (!slug) notFound();

  const client = db();
  const feed = await q.feedBySlug(client, slug);
  if (!feed) notFound();

  const rings = await webrings.ringsForFeed(client, String(feed.id)).catch(() => []);

  const base = siteUrl();
  const rawPath = socialPathFor(feed);
  const path = rawPath.includes('?') ? `/${String(feed.slug)}` : rawPath;
  const pageUrl = `${base}${path}`;
  const label = feed.social_ref ? path.replace(/^\//, '') : String(feed.title ?? '');
  const title = plainText(feed.social_ref ? socialDisplayTitle(feed, label) : label) || String(feed.slug);

  // The member's own homepage in every hop: what they typed in the box, else
  // the site the feed says it belongs to.
  const asked = Array.isArray(params.site) ? params.site[0] : params.site;
  const site = embedSite(asked) ?? embedSite(feed.site_url);

  return (
    <>
      <h1>Added to the directory</h1>
      <Steps current="live" />

      <section className="guided-panel" aria-labelledby="live-h">
        <h2 id="live-h">Live</h2>
        <p>
          <strong>{title}</strong> is listed at <a href={path}>{pageUrl}</a>. New posts show up there
          as the crawler reads them, and the email you gave gets one note when it is settled.
        </p>
        <div className="detail-actions">
          <a className="button" href={path}>
            Open the page
          </a>
          <Share url={pageUrl} title={title} />
        </div>
        <ShareRow url={pageUrl} title={title} />
      </section>

      <section className="guided-panel" aria-labelledby="badge-h">
        <h2 id="badge-h">Badge (optional)</h2>
        {rings.length > 0 ? (
          <>
            <p>
              Your feed is in {rings.length === 1 ? 'a webring' : `${rings.length} webrings`}:{' '}
              {rings.map((ring, i) => (
                <span key={ring.slug}>
                  {i > 0 ? ', ' : ''}
                  <a href={`/ring/${encodeURIComponent(ring.slug)}`}>{plainText(ring.title)}</a>
                </span>
              ))}
              . Put this row in your footer to be an active member and send readers round the ring:
            </p>
            <RingEmbedPanel
              base={base}
              rings={rings}
              site={site}
              action="/submit/live#badge-h"
              idPrefix="live-embed"
              hidden={{ feed: String(feed.slug) }}
            />
          </>
        ) : (
          <p>
            Nothing to paste yet. Feeds join the <a href="/ring">webrings</a> for the topics they
            write about once the crawler has read them; each ring&apos;s page has the footer row to
            paste. You can also <a href="/ring/new">start a ring</a> of your own.
          </p>
        )}
      </section>

      <p className="hint">
        Got another? <a href="/submit">Add the next one</a>.
      </p>
    </>
  );
}
