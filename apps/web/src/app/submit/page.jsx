import { AD_TEXT } from '../../lib/ads.js';
import Ad from '../Ad.jsx';
import Toolbar from '../Toolbar.jsx';
import Uploader from './Uploader.jsx';
import Steps from './Steps.jsx';
import { currentUser } from '../../lib/auth.js';

export const metadata = {
  title: 'Submit a blog',
  description:
    'Add a URL, a playlist, a list of URLs, an OPML export or a text file of feed URLs to the directory. No account needed, just an email for one note when it is listed.',
};

/**
 * @param {{ searchParams: Promise<{ error?: string, url?: string, input?: string, title?: string }> }} props
 */
export default async function SubmitPage({ searchParams }) {
  const params = await searchParams;

  // The PWA manifest declares a share_target pointing here, so sharing a link
  // from a phone lands as ?url= (or ?input= for shared text). Prefill from
  // either so the flow is one tap.
  const shared = (params.url ?? params.input ?? '').trim();
  const user = await currentUser();

  // One address goes to the guided add; a list (or anything sent back with an
  // error) stays in the paste box, which is where it was typed.
  const many = /[\s,]/.test(shared);
  const guided = many || params.error ? '' : shared;

  return (
    <>
      <h1>Submit a blog</h1>
      <p className="lede">
        Paste a homepage and we will find the feed. A playlist works too — an m3u, m3u8 or pls is
        read as a feed of what it lists, and a live stream lands under Live. No account, no waiting
        list, no fee. Leave your email and we write once when it is listed, or tell you why not.
      </p>

      {params.error === 'email' ? (
        <p className="notice">
          Add your email so we can tell you when your feed is listed. We send one note per
          submission and nothing else.
        </p>
      ) : params.error === 'large' ? (
        <p className="notice">
          That file is too big to send in one piece. The uploader below reads it in your browser and
          sends the feeds a few thousand at a time instead, which has no size limit worth the name —
          but it needs JavaScript. With JavaScript off, split the file into pieces under 10 MB —
          each one may hold as many feeds as it likes — or post them to <code>/api/submit</code>{' '}
          yourself.
        </p>
      ) : (
        params.error && (
          <p className="notice">
            We could not find a feed at that address. Check the URL, or paste the feed or playlist
            link directly.
          </p>
        )
      )}

      {/*
       * Both forms live in the client component now, and they are still plain
       * forms: same action, same method, same behaviour with JavaScript off.
       * What it adds is the reading and batching that make a very large file
       * importable at all — see Uploader for why that cannot be done at the
       * server end.
       */}
      <Steps current="website" />

      {/*
       * The guided add: one address, checked before anything is stored, then
       * reviewed, then added by the same /api/submit post as everything else.
       * A GET form, so it works with JavaScript off and the check page is a
       * URL somebody can reload.
       */}
      <form className="submit-box guided-form" action="/submit/check" method="get">
        <p className="eyebrow">Step 1: the website or its feed</p>
        <input
          type="text"
          name="url"
          inputMode="url"
          autoComplete="url"
          defaultValue={guided}
          placeholder="example.com, or example.com/feed.xml"
          aria-label="Website or feed address"
          required
        />
        <div className="submit-actions">
          <button type="submit">Check it</button>
        </div>
      </form>

      <h2>Several at once, or a file</h2>
      <Uploader shared={guided ? '' : shared} signedIn={Boolean(user)} />

      {/*
       * The only ad on the funnel, and it is below both forms and the hint
       * text: putting inventory above a conversion step buys pennies of
       * impression against whatever the conversion is worth, and here the
       * conversion is the directory itself growing. Above the API example,
       * though, so it never ends the page against the footer.
       */}
      <Ad format={AD_TEXT} />

      <h2>For agents</h2>
      <p>Same endpoint, JSON in and JSON out:</p>
      <pre className="snippet">{`curl -X POST https://rssamp.com/api/submit \\
  -H 'content-type: application/json' \\
  -d '{"urls":["example.com","another.blog"],"email":"you@example.com"}'`}</pre>

      <p>
        A catalogue too large to post in one request goes in the same way the uploader sends it —
        open a submission, add batches of feeds to it, then close it:
      </p>
      <pre className="snippet">{`curl -X POST https://rssamp.com/api/submit/begin \\
  -H 'content-type: application/json' \\
  -d '{"kind":"opml","sample":"<opml>…","email":"you@example.com"}'
# → {"submissionId":"…","maxEntriesPerBatch":5000}

curl -X POST https://rssamp.com/api/submit/batch \\
  -H 'content-type: application/json' \\
  -d '{"submissionId":"…","offset":0,"entries":[{"url":"example.com/feed.xml"}]}'

curl -X POST https://rssamp.com/api/submit/finish \\
  -H 'content-type: application/json' \\
  -d '{"submissionId":"…","email":"you@example.com"}'`}</pre>

      <Toolbar />
    </>
  );
}
