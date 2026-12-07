import { siteUrl } from '../lib/db.js';
import { shareRow } from '../lib/guided.js';

/**
 * Share on the networks, one plain link each: X, Bluesky, W3BS Social,
 * Mastodon, LinkedIn, Reddit, Hacker News and the rest of the house list from
 * @profullstack/bulk-submit/share.
 *
 * A server component on purpose. Every link is an ordinary `<a href>` to the
 * network's own compose page, so the row works with JavaScript off; copying the
 * link is the `Share` panel's job, which sits beside it.
 *
 * @param {{ url: string, title: string, label?: string }} props
 */
export default function ShareRow({ url, title, label = 'Share on' }) {
  const links = shareRow({ url, title, base: siteUrl() });

  return (
    <nav className="share-row" aria-label="Share on social networks">
      <span className="share-row-label">{label}</span>
      {links.map((link) => (
        <a
          key={link.id}
          data-sh={link.id}
          href={link.href}
          target="_blank"
          rel="noopener nofollow"
          title={`Share on ${link.label}`}
        >
          {link.label}
        </a>
      ))}
    </nav>
  );
}
