import { notFound } from 'next/navigation';
import { q, queue, reactions, translations } from '@rssamplifier/db';
import { sanitizeHtml } from '@rssamplifier/feed';
import { ensureTranslation, languageName, normalizeLang } from '@rssamplifier/translate';

import { db, siteUrl } from '../../../lib/db.js';
import { currentUser } from '../../../lib/auth.js';
import { popularLanguages } from '../../../lib/languages.js';
import { isEpisode, isPicture, isWatchable, playableMedia } from '../../../lib/media.js';
import { readerView } from '../../../lib/reader.js';
import { thumbSrc } from '../../../lib/thumbs.js';
import { lanesOffered, trackFor } from '../../../lib/queue.js';
import { shareText } from '../../../lib/share.js';
import { AD_TEXT } from '../../../lib/ads.js';
import Ad from '../../Ad.jsx';
import Comments from '../../Comments.jsx';
import EpisodePlayer from '../../EpisodePlayer.jsx';
import LanguageBar from '../../LanguageBar.jsx';
import PlayButton from '../../PlayButton.jsx';
import PostActions from '../../PostActions.jsx';
import ShareRow from '../../ShareRow.jsx';
import QueueButton from '../../QueueButton.jsx';
import ReaderToolbar from '../../ReaderToolbar.jsx';
import { pageParam } from '../../../lib/pageParam.js';

export const dynamic = 'force-dynamic';

/**
 * @param {{ params: Promise<{ slug: string }> }} props
 */
export async function generateMetadata({ params }) {
  const slug = pageParam((await params).slug);
  const feed = await q.feedBySlug(db(), slug);
  return {
    title: feed ? `Reading · ${feed.title}` : 'Not found',
    // The reader is a view of someone else's page; it should never compete with
    // the original in search results.
    robots: { index: false, follow: true },
  };
}

/**
 * Read one post without leaving the directory.
 *
 * Kagi's Small Web keeps its bar on screen while you read by framing the page,
 * and that is what makes browsing feel like one place rather than a list of
 * outbound links. This does the same: the post is framed, the roaming toolbar
 * stays put, and moving through a blog's archive never costs a round trip
 * through an index.
 *
 * Not every site permits it — plenty send X-Frame-Options or a frame-ancestors
 * policy — and a browser gives the embedder no way to detect that from the
 * outside. So the policy is checked server-side first and a refusal renders an
 * honest card rather than a blank rectangle.
 *
 * A lot of the small web is not written in English, and a post nobody in the
 * room can read is a dead end no matter how well it is framed. Asking for a
 * language translates the whole post — title, summary and body — and the
 * translated article is rendered here in place of the frame.
 *
 * That last part is a reversal, and worth saying why. The frame shows the
 * publisher's own page, served from their server, and nothing we do can
 * translate it; a reader who asked for Swedish and got a Swedish headline over
 * an English page has been shown that they cannot read this, not helped to.
 * The post's own text is something we already hold, so when a translation
 * exists the reader gets that instead, and the original is one click away in
 * the toolbar — where it now matters more, not less.
 *
 * @param {{
 *   params: Promise<{ slug: string }>,
 *   searchParams: Promise<{ p?: string, lang?: string }>,
 * }} props
 */
export default async function ReaderPage({ params, searchParams }) {
  const slug = pageParam((await params).slug);
  const { p: guid, lang } = await searchParams;

  const client = db();
  const feed = await q.feedBySlug(client, slug);
  if (!feed) notFound();

  const feedId = String(feed.id);

  // The post list doubles as the reader's running order, so newer/older are
  // just neighbours in the same query the blog page already makes.
  const posts = await q.itemsForFeed(client, feedId, 200);
  const index = guid ? posts.findIndex((item) => String(item.guid) === guid) : 0;

  // That window is a running order, not the archive: a fifth of all the posts
  // we hold sit outside their own feed's newest 200. Search reaches them, so
  // the reader has to as well — fall back to fetching the one post by guid and
  // simply do without neighbours, rather than claiming it does not exist.
  const inOrder = index >= 0 && posts[index] !== undefined;
  const post = inOrder ? posts[index] : guid ? await q.itemByGuid(client, feedId, guid) : null;

  if (!post) notFound();

  const postUrl = post.url ? String(post.url) : null;

  const audio = post.audio_url ? String(post.audio_url) : null;
  const mediaType = post.audio_type ? String(post.audio_type) : null;

  // A video post is not a page that failed to frame.
  //
  // YouTube's watch page refuses framing, like most video hosts, so a video
  // arrived here as "this site does not allow itself to be embedded" over a
  // link out — while the embed that does work sat docked in the corner at a
  // third of the width. The enclosure says what the post is, and when it says
  // video the video is the post: it plays where the article would be, and the
  // description goes under it, which is where a description goes.
  const watchable = isWatchable(post);

  // What to hand the player, which is not always the enclosure: a PeerTube post
  // plays through its embed, because the file its feed points at is a download
  // endpoint that stops resolving when the instance re-encodes.
  const media = playableMedia(post);

  // Reactions hang off the item id, which never leaves the server: the page and
  // the API both address a post as (slug, guid).
  const itemId = String(post.id);

  // Listed, but not to be handed on: see readerView and corpus-opt-out.js.
  const optOut = Number(feed.dataset_opt_out ?? 0) === 1;

  // Asked only when the answer can change anything. Framing a video host is not
  // on the table, and this is a request to somebody else's server on the way to
  // rendering every video page.
  //
  // When the answer is "you may not frame this", the same response is read for
  // the article rather than thrown away — see lib/reader.js. That is the whole
  // point: a refusal used to end the reader's job, and now it only changes how
  // the post is rendered.
  const verdict =
    postUrl && !watchable
      ? await readerView({ itemId, url: postUrl, optOut })
      : { frameable: false, reason: watchable ? 'video-post' : 'no-url', article: null };

  const nav = await q.neighbours(client, String(feed.created_at));
  const user = await currentUser();
  const userId = user ? String(user.id) : null;

  const [score, mine, thread, languages, queued] = await Promise.all([
    reactions.scoreFor(client, itemId),
    userId ? reactions.reactionFor(client, userId, itemId) : { liked: false, vote: 0 },
    reactions.commentsFor(client, itemId),
    popularLanguages(),
    // Which lanes already hold this post, so the button says "Queued" rather
    // than offering to add it a second time. Asked only when there is somebody
    // to ask about.
    userId ? queue.lanesForItems(client, userId, [itemId]) : {},
  ]);

  /** @type {('read'|'listen'|'watch')[]} */
  const inQueue = queued[itemId] ?? [];

  // What the roaming player can carry away from this page. Null for a YouTube
  // or PeerTube post — those play in their own iframe, which cannot be started,
  // seeked or resumed from outside it.
  const track = trackFor(post, { slug, feedTitle: String(feed.title) });

  // The URL wins over the stored preference, so a link someone was sent lands
  // in the language it names; with nothing in the URL the account's own choice
  // carries over from the last post they read.
  const asked =
    normalizeLang(lang) ??
    (userId ? normalizeLang(await translations.readingLanguage(client, userId)) : null);

  // Any language the URL can spell, not only the eight the bar offers. The bar
  // is a shortlist of what the directory is mostly written in; a link someone
  // was sent — or a reader whose language is not in the top eight — asked for
  // something real either way, and refusing it silently is how "?lang=sv did
  // nothing" happens.
  const wanted = asked;

  // Anonymous readers get translations somebody else already paid for: the row
  // is written, serving it costs nothing, and the alternative is showing a
  // reader English on a page whose translation is sitting in the database.
  // Paying for a *new* one still needs an account — ensureTranslation stops at
  // the cache without a userId. See /api/translate.
  const source = await translations.itemText(client, itemId);

  // The body to translate, which is now the extracted article when the feed
  // itself carried only a summary. Before this, asking for a language on a
  // summary-only feed translated a headline and left the reader on an English
  // card — the translator had nothing else to work with. It does now.
  // Not for a publisher who opted out: a translated copy of their article is
  // still their article. The title and summary are what their feed syndicates.
  const translatable = optOut
    ? null
    : source?.content_html
      ? String(source.content_html)
      : (verdict.article?.html ?? null);

  const attempt = wanted
    ? await ensureTranslation(client, {
        itemId,
        title: String(post.title),
        summary: post.summary === null ? null : String(post.summary),
        contentHtml: translatable,
        targetLang: wanted,
        sourceLang: feed.language === null ? null : String(feed.language),
        userId,
      })
    : { translation: null, limited: false };

  const translated = attempt.translation;

  const title = translated ? translated.title : String(post.title);
  const summary = translated ? translated.summary : (post.summary ?? null);
  const sourceLang = normalizeLang(translated?.sourceLang ?? feed.language);

  // The body to render, already sanitized. Translated bodies are sanitized on
  // the way out of the translator as well; the original is sanitized here
  // because until now nothing rendered it and it has never been through a
  // sanitizer at all.
  const article = translated?.contentHtml && !optOut
    ? translated.contentHtml
    : source?.content_html
      ? sanitizeHtml(String(source.content_html))
      : // Sanitized before it was stored, so it does not go round again.
        (verdict.article?.html ?? null);

  // Framing is what the reader does with a post it cannot show itself. A
  // translated article is one it can, so the frame gives way to it.
  const readable = Boolean(translated?.contentHtml);

  // Whether the media is the post or a file attached to one. Judged on what the
  // feed shipped rather than on what is being rendered, so the answer does not
  // change when a reader asks for a translation.
  const episode = isEpisode(post, source?.content_html ?? null, source?.content_chars ?? null);

  // The article we read off a page that refused to be framed — used only when
  // there is no translation to show in its place, since a translated body is
  // the same article in a language the reader asked for.
  const extracted = readable || watchable ? null : verdict.article;

  // Whether a frame is on screen, which the toolbar needs to know: only a
  // framed post can wander off the post it started on, and only then does
  // "Open ↗" have to follow rather than point at where the reader began.
  const framed = !watchable && !readable && verdict.frameable && Boolean(postUrl);

  // An audio post is not a page that failed to frame either.
  //
  // The video branch above already makes this argument; it just never got made
  // about audio, because audio had the docked player and looked handled. It was
  // not: a track on a Funkwhale instance sends X-Frame-Options, and its page is
  // a JavaScript app, so extraction comes back with nothing to render. Both
  // escapes closed, the post fell through to the last branch — a notice saying
  // the site refuses to be embedded, over a button sending the reader away —
  // while the mp3 sat in a player docked in the corner, ready to play. The
  // reader had the post the whole time and told the reader it did not.
  //
  // Narrower than `watchable` on purpose. A page that frames still frames: a
  // podcast's own episode page is worth showing, and the docked player keeps
  // the episode going behind it. This is only the branch where there is nothing
  // to show and something to play.
  const listenable = !watchable && !readable && !framed && !extracted && Boolean(media.src);

  // The post's own picture, when that is the whole post.
  //
  // A third branch on the argument the video and audio ones make, closing the
  // last hole it left. A photoblog entry, a fediverse note, a comic, an image
  // board's item: the feed carries the picture in its <description>, the item
  // page is a JavaScript app that extracts to nothing, and its host refuses
  // framing — so all three escapes shut and the post fell through to a notice
  // saying the site will not be embedded, over a link out, with the picture
  // nowhere on the page.
  //
  // It was on the page until recently, inside the body, which makes this a
  // regression rather than a gap. #106 stopped storing `content_html` to keep
  // the database from growing, on the reasoning that `item_extracts` re-fetches
  // an article the first time somebody reads it. True of an article. Not true
  // of a picture: there is no prose to extract, so the extractor stores `empty`
  // and the reader is left holding nothing.
  //
  // `image_url` is the answer because it never went anywhere. Ingest has always
  // stored the picture a post declares — it is what the listings put beside
  // every headline — so this costs no column, no crawl and no backfill, and it
  // works on the rows already written as well as the ones still to come.
  const picture = thumbSrc(post.image_url);

  // Whether anything on this page is the post itself rather than a description
  // of it. An extract is; a body is, unless it is the summary again wrapped in
  // tags — which is exactly the shape a picture post's body has once the
  // picture has been taken out of it.
  const bodyShown = Boolean(extracted) || (Boolean(article) && !repeats(article, summary));

  // Narrower than the audio branch for the reason that one is narrower than the
  // video branch: a page that frames still frames, and a post with words of its
  // own still shows them. This is only the case where the picture is all there
  // is.
  const viewable =
    !watchable && !readable && !framed && !listenable && !bodyShown && Boolean(picture);

  // Whether the pictures in the body get to be the size they were drawn.
  //
  // Two ways to qualify, because one test alone gets a category wrong. The body
  // is judged on its own shape — a strip with a caption, a photograph with a
  // line under it — which is what catches picture posts wherever they turn up,
  // in a photoblog or a fediverse note or a comic that was never filed as one.
  //
  // And the category is trusted outright, because a comic whose author writes a
  // paragraph under the strip is still a comic and the body test would call it
  // prose. Filing a feed under /comics is a person saying what its posts are;
  // there is no reason to then measure the words and disagree.
  const body = extracted?.html ?? article;
  const pictures = String(feed.kind ?? '') === 'comic' || isPicture(body);

  // Where this post lives, absolute, because a shared link is pasted somewhere
  // that has no idea what host it came from.
  //
  // The language rides along only when the URL asked for it. `wanted` also
  // carries the account's own reading preference, and a reader who set theirs
  // to Swedish should not be sending everyone they know a Swedish link.
  const asIn = normalizeLang(lang);
  const shareHref =
    `${siteUrl()}/${slug}/read?p=${encodeURIComponent(String(post.guid))}` +
    (asIn ? `&lang=${encodeURIComponent(asIn)}` : '');

  // The gist, in whatever language the page is being read in, falling back to
  // the body when the feed shipped no summary — a post with nothing but a
  // headline still shares fine, it just shares as a headline and a link.
  const blurb = shareText({
    title,
    summary: summary ?? article ?? extracted?.html ?? '',
    url: shareHref,
  });

  return (
    <div className="reader">
      <div className="reader-head">
        <p className="eyebrow">
          <a href={`/${slug}`}>{String(feed.title)}</a>
          {post.published_at ? ` · ${formatDate(post.published_at)}` : ''}
        </p>
        <h1>{title}</h1>

        <LanguageBar
          slug={slug}
          guid={String(post.guid)}
          languages={languages}
          active={wanted}
          signedIn={Boolean(userId)}
        />

        {translated && (
          <p className="translated-note">
            Translated {sourceLang ? `from ${languageName(sourceLang, 'en')} ` : ''}by machine. The
            original is a click away in the toolbar.
          </p>
        )}

        {/*
         * Worth saying out loud rather than silently showing the original: this
         * is the one failure that fixes itself, and a reader who is told the
         * limit resets will come back instead of concluding the feature is
         * broken. Posts somebody has already had translated stay readable
         * throughout — the limit is on paying for new ones, not on reading.
         */}
        {attempt.limited && (
          <p className="translated-note">
            Translation limit reached for today — showing the original. Posts already translated
            still are.
          </p>
        )}

        {/*
         * The translation is running in the background (c0mpute takes minutes
         * under load). The original shows meanwhile; reloading later is a
         * cache hit and costs the reader nothing more.
         */}
        {'pending' in attempt && attempt.pending && (
          <p className="translated-note">
            Translating this post — it takes a few minutes. Showing the original until it is
            ready; reload this page later to read it in your language.
          </p>
        )}

        <PostActions
          slug={slug}
          guid={String(post.guid)}
          score={score.score}
          liked={mine.liked}
          vote={mine.vote}
          signedIn={Boolean(userId)}
          shareUrl={shareHref}
          shareTitle={title}
          shareText={blurb}
        />

        <ShareRow url={shareHref} title={title} />

        {/* Save it for later, in the lane it belongs to. A media post offers
            both its own lane and the read lane, because show notes and the
            episode are two different intentions about the same post. Back to
            this exact view afterwards, translation and all. */}
        <QueueButton
          slug={slug}
          guid={String(post.guid)}
          lanes={lanesOffered(post)}
          queued={inQueue}
          next={`/${slug}/read?p=${encodeURIComponent(String(post.guid))}${
            wanted ? `&lang=${encodeURIComponent(wanted)}` : ''
          }`}
        />
      </div>

      {/*
       * The whole post, in the reader's language, in place of the frame.
       *
       * dangerouslySetInnerHTML with two untrusted authors behind it — the
       * publisher and the model — so nothing reaches here that has not been
       * through sanitizeHtml, which is an allowlist and drops scripts,
       * handlers, embeds and unsafe URL schemes.
       */}
      {watchable ? (
        <>
          {/*
           * The player, where the article would be, with the video loaded and
           * one click from playing. Nothing is autoplayed: a video that starts
           * talking because somebody opened a page is the behaviour every
           * reader of this directory left somewhere else to avoid.
           */}
          <EpisodePlayer
            inline
            attached={!episode}
            kind={media.kind}
            src={media.src}
            type={mediaType}
            title={title}
            seconds={post.audio_seconds ? Number(post.audio_seconds) : null}
            feedTitle={String(feed.title)}
          />

          {/* Take it with you. The video is the post here, so it plays in the
              column rather than in the corner — but a reader who wants to keep
              browsing should not have to choose between the video and the rest
              of the directory. Only for a file we hold a player for: an embed
              cannot be moved, paused or resumed from outside its own frame. */}
          {track && (
            <PlayButton
              track={track}
              lane="watch"
              href={postUrl ?? `/${slug}`}
              className="dock-handoff"
              label="Keep playing while I browse"
              resume
            />
          )}

          {summary && <p className={`lede${translated ? ' translated' : ''}`}>{summary}</p>}

          {/* The body, whether it is show notes or a whole article.
            *
            * This was gated on `!summary`, and that gate was the bug: a feed
            * that ships both a <description> and a full <content:encoded> — a
            * WordPress blog, which is most of them — had the article thrown
            * away and the two-line excerpt shown in its place. The reader had
            * the post and refused to render it. There is no case where having
            * an excerpt is a reason to withhold the text it is an excerpt of.
            */}
          {article && (
            <article
              className={`reader-article${pictures ? ' pictures' : ''}${translated ? ' translated' : ''}`}
              lang={translated ? (wanted ?? undefined) : undefined}
              dangerouslySetInnerHTML={{ __html: article }}
            />
          )}

          {postUrl && (
            <p className="hint">
              <a href={postUrl} target="_blank" rel="noopener">
                {episode ? 'Watch on' : 'Read the original on'} {hostOf(postUrl)} ↗
              </a>
            </p>
          )}

          {/* No ad here, for the reason the framed branch has none: what fills
              the screen is somebody else's video, and selling space around it
              would be earning off their work. */}
        </>
      ) : readable ? (
        <>
          {summary && <p className="lede translated">{summary}</p>}
          <article
            className={`reader-article${pictures ? ' pictures' : ''} translated`}
            lang={wanted ?? undefined}
            dangerouslySetInnerHTML={{ __html: article ?? '' }}
          />

          {translated?.truncated && (
            <p className="notice">
              This post was longer than one translation, so it stops partway. The rest is on the
              original site — the toolbar below has the link.
            </p>
          )}

          {postUrl && (
            <p className="hint">
              <a href={postUrl} target="_blank" rel="noopener">
                Read the original on {hostOf(postUrl)} ↗
              </a>
            </p>
          )}
        </>
      ) : (
        <>
          {/*
           * Not translated, so the frame stands and the summary sits above it:
           * the frame is the publisher's own page in its own language, and
           * this is the gist in the reader's, so they can decide whether the
           * page below is worth the effort.
           */}
          {translated && summary && verdict.frameable && (
            <p className="lede translated">{summary}</p>
          )}

          {framed && postUrl ? (
            <iframe
              className="reader-frame"
              // Not the publisher's URL, which is what this used to be, and
              // what made the frame a one-click surface: a link inside it
              // loads *into* it, and most of the web refuses to be framed, so
              // the second click landed on "refused to connect" in the middle
              // of the reader. Serving the page through /api/frame is what
              // makes its links ours to point somewhere that opens — the page
              // is still theirs, and still assembled from their server.
              //
              // It costs the publisher nothing extra: the request the browser
              // used to make for the document is the request we make instead.
              src={`/api/frame?u=${encodeURIComponent(postUrl)}`}
              title={title}
              // The framed page is a stranger's: allow it to render and
              // navigate itself, and nothing else. No same-origin — so even
              // though it is now served from our host, it runs with no origin
              // at all and can never reach into this document. The response
              // says the same thing in a header, for anyone who loads it
              // outside this frame.
              sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms"
              referrerPolicy="no-referrer-when-downgrade"
              loading="eager"
            />
          ) : extracted ? (
            <>
              {/*
               * The article, read off the page the site would not let us frame.
               *
               * This is the branch that used to be a dead end: a notice saying
               * the site refuses to be embedded, a one-line summary, and a
               * button sending the reader somewhere else to do the one thing
               * they came here for. The refusal is still real — it is why the
               * frame is not here — but it is no longer the reader's problem,
               * so it is not the reader's notice either.
               *
               * Sanitized on the way into the database, by the same allowlist
               * every other body on this page goes through.
               */}
              <p className="meta">
                {extracted.byline ? `${extracted.byline} · ` : ''}
                {extracted.siteName ?? hostOf(postUrl ?? '')}
              </p>

              {/*
               * A paid post's free preview, and said to be one. The
               * alternative was worse both ways: before this the preview was
               * thrown away for being short and the reader got "this site
               * does not allow itself to be embedded" over a post we had the
               * opening of; showing it without the label would have the
               * piece end mid-thought as if that were the author's doing.
               * The cut is the publisher's, and the link below is where
               * the rest is.
               */}
              {extracted.preview && (
                <p className="reader-preview">
                  This is the free preview. The rest is for subscribers on{' '}
                  {extracted.siteName ?? hostOf(postUrl ?? '')}.
                </p>
              )}

              <article
                className={`reader-article${pictures ? ' pictures' : ''}`}
                dangerouslySetInnerHTML={{ __html: extracted.html }}
              />

              {postUrl && (
                <p className="hint">
                  <a href={postUrl} target="_blank" rel="noopener">
                    {extracted.preview ? 'Continue reading' : 'Read the original'} on {hostOf(postUrl)} ↗
                  </a>
                </p>
              )}

              {/*
               * No ad, and the reason is the one already written a few lines
               * down: an ad here would be money made off somebody else's
               * writing. That this page rendered their article rather than
               * framing it changes how it got here, not whose it is.
               */}
            </>
          ) : listenable ? (
            <>
              {/*
               * The post, playing, where the refusal notice used to be.
               *
               * Inline rather than docked for the reason the video branch is:
               * this is the thing the reader came for, and the alternative on
               * offer is an apology in the middle of the screen with the actual
               * post shrunk into the corner beneath it. Still `preload="none"`
               * — nothing has been said about wanting to hear it yet.
               */}
              <EpisodePlayer
                inline
                attached={!episode}
                kind={media.kind}
                src={media.src}
                type={mediaType}
                title={title}
                seconds={post.audio_seconds ? Number(post.audio_seconds) : null}
                feedTitle={String(feed.title)}
              />

              {/* The same offer the video branch makes, for the same reason:
                  this player is in the page because the post is the audio, and
                  wanting to keep listening is not a reason to stay put. */}
              {track && (
                <PlayButton
                  track={track}
                  lane="listen"
                  href={postUrl ?? `/${slug}`}
                  className="dock-handoff"
                  label="Keep playing while I browse"
                  resume
                />
              )}

              {summary && <p className={`lede${translated ? ' translated' : ''}`}>{summary}</p>}

              {/* Show notes, or an article the audio came attached to.
                  Withheld only when it is the summary again — a track whose
                  feed puts the same sentence in <description> and <content>
                  printed "Acoustic guitar that I recorded at home" twice,
                  once as the lede and once as the body. Not the fallback
                  branch's `!summary` gate, which throws away a whole article
                  whenever a feed also shipped an excerpt of it. */}
              {article && !repeats(article, summary) && (
                <article
                  className={`reader-article${pictures ? ' pictures' : ''}${translated ? ' translated' : ''}`}
                  lang={translated ? (wanted ?? undefined) : undefined}
                  dangerouslySetInnerHTML={{ __html: article }}
                />
              )}

              {postUrl && (
                <p className="hint">
                  <a href={postUrl} target="_blank" rel="noopener">
                    {episode ? 'Listen on' : 'Read the original on'} {hostOf(postUrl)} ↗
                  </a>
                </p>
              )}

              {/*
               * An ad, unlike the video branch, and the difference is what is
               * on screen. A video fills the column, so a unit beside it is
               * sold against somebody else's work. An audio transport is a
               * strip: the page around it is this summary and this link, the
               * same page the fallback branch below carries a unit on.
               */}
              <Ad format={AD_TEXT} />
            </>
          ) : viewable ? (
            <>
              {/*
               * The picture, where the refusal notice used to be.
               *
               * The full width of the column rather than the 131px it gets
               * beside a headline in a listing: this is the post, not a marker
               * for one. Never scaled up past its own size, for the reason
               * written over `.reader-article.pictures img` — a small drawing
               * stretched across a monitor is worse than a small drawing.
               *
               * `alt=""` because the h1 directly above is the caption the
               * publisher wrote, and repeating it here would have a screen
               * reader say it twice. That empty alt is also what lets a dead
               * URL disappear rather than draw a broken-image icon — see
               * Thumb.jsx, and the handler in the layout that hides one.
               */}
              <p className="reader-picture">
                <img src={picture ?? ''} alt="" decoding="async" />
              </p>

              {summary && <p className={`lede${translated ? ' translated' : ''}`}>{summary}</p>}

              {postUrl && (
                <p className="hint">
                  <a href={postUrl} target="_blank" rel="noopener">
                    See it on {hostOf(postUrl)} ↗
                  </a>
                </p>
              )}

              {/* No ad, on the video branch's reasoning rather than the audio
                  branch's: what fills this column is somebody else's picture,
                  and a unit sold beside it is money made off their work. An
                  audio transport is a strip with our own summary around it;
                  this is the whole page. */}
            </>
          ) : (
            <div className="reader-fallback">
              <p className="notice">
                {explain(verdict.reason)} You can still read it on the original site — the toolbar
                below keeps your place in the directory.
              </p>

              {summary && <p className={`lede${translated ? ' translated' : ''}`}>{summary}</p>}

              {/* The post's own text, where the publisher put it in the feed.
                  Better than a link nobody can follow when the site refuses to
                  be framed — which is most of the reason this branch exists.

                  Was gated on `!summary`, which is the gate the video branch
                  above already calls a bug: having an excerpt is not a reason
                  to withhold the thing it is an excerpt of. This is the last
                  copy of it. A webcomic feed is what makes the difference
                  visible — its description is a thumbnail wrapped in a link,
                  and stripped of its markup that is the summary word for word,
                  so the reader printed the caption and dropped the picture. */}
              {article && !repeats(article, summary) && (
                <article
                  className={`reader-article${pictures ? ' pictures' : ''}`}
                  dangerouslySetInnerHTML={{ __html: article }}
                />
              )}

              {postUrl && (
                <p>
                  <a className="button" href={postUrl} target="_blank" rel="noopener">
                    Read on {hostOf(postUrl)} ↗
                  </a>
                </p>
              )}

              {/*
               * The only advertising in the reader, and only on this branch.
               *
               * When the frame loads, everything on screen is somebody else's
               * article and the money an ad made here would be made off their
               * writing. That is the same reason this page is already noindex
               * — it must not compete with the original — and selling space
               * around it would be the same trespass with a bill attached.
               *
               * This branch is different: nothing was framed, so the page is
               * our own summary and our own link out, and it can carry a unit.
               */}
              <Ad format={AD_TEXT} />
            </div>
          )}
        </>
      )}

      <Comments slug={slug} guid={String(post.guid)} comments={thread} userId={userId} />

      {/* Docked above the toolbar, so the episode keeps playing while the
          show notes scroll behind it. Audio only: a video is already playing
          up where the article would be, and two players on one page is one
          player too many. Same reason `listenable` is excluded — that branch
          moved this player up into the post. */}
      {audio && !watchable && !listenable && (
        <EpisodePlayer
          kind={media.kind}
          src={media.src}
          type={mediaType}
          title={title}
          seconds={post.audio_seconds ? Number(post.audio_seconds) : null}
          feedTitle={String(feed.title)}
          // Handed to the roaming player, which takes it over whenever it is
          // idle and hides this one. With JavaScript off nothing takes it and
          // this is the docked player the reader has always had.
          offer={track}
        />
      )}

      <ReaderToolbar
        slug={slug}
        feedTitle={String(feed.title)}
        postUrl={postUrl}
        framed={framed}
        prevGuid={inOrder && index > 0 ? String(posts[index - 1].guid) : null}
        nextGuid={inOrder && index < posts.length - 1 ? String(posts[index + 1].guid) : null}
        nextBlog={nav.next}
      />
    </div>
  );
}

/**
 * Does this body say only what the summary already said?
 *
 * The two are different fields and usually different lengths — a description
 * and the post it describes — but plenty of feeds put one sentence in both,
 * and then a page that renders both shows the reader the same sentence twice.
 *
 * Equality rather than "the summary is a prefix of the body", which is the
 * ordinary excerpt-and-article case and exactly the one worth rendering: the
 * summary is the first paragraph, and the body is the other twenty.
 *
 * A body carrying a picture is never a repeat, however identical the words.
 * The summary is plain text — it is made by stripping the markup off this very
 * body — so for a webcomic, whose feed ships a thumbnail wrapped in a link and
 * captioned "New comic!", the two texts match exactly while only one of them
 * is the comic.
 *
 * @param {string} html the body, as it will be rendered
 * @param {unknown} summary
 * @returns {boolean}
 */
function repeats(html, summary) {
  const text = (value) =>
    String(value ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  if (/<(?:img|figure|picture|video|audio|iframe)\b/i.test(String(html ?? ''))) return false;

  const gist = text(summary);
  return gist.length > 0 && text(html) === gist;
}

/**
 * Say why a page could not be framed, in words a reader can act on.
 *
 * @param {string} reason
 * @returns {string}
 */
function explain(reason) {
  if (reason.startsWith('x-frame-options') || reason === 'csp-frame-ancestors') {
    return 'This site does not allow itself to be embedded.';
  }
  if (reason === 'timeout') return 'This site took too long to answer.';
  if (reason.startsWith('http-')) return 'This page did not load.';
  // Said as the passing thing it is. Every other reason here is a fact about
  // the page that will read the same tomorrow, and the default wording borrows
  // that permanence — which for a reader who need only wait a moment is the
  // one wrong thing to tell them. See lib/pageGate.js.
  if (reason === 'busy') return 'The reader is busy right now; this one is worth trying again.';
  if (reason === 'publisher-opt-out') return 'The publisher asks that their writing be read on their own site.';
  return 'This page cannot be shown here.';
}

/**
 * @param {unknown} iso
 * @returns {string}
 */
function formatDate(iso) {
  const d = new Date(String(iso));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * @param {string} url
 * @returns {string}
 */
function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}
