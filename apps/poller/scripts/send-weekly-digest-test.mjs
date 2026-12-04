import { connect, newsletter } from '@rssamplifier/db';
import { emailEnabled, sendEmail } from '@rssamplifier/mail';
import {
  isoWeek,
  listHeaders,
  nextSlot,
  renderIssue,
  siteOrigin,
  slotConfig,
  unsubscribeUrl,
} from '@rssamplifier/notify';

const RECIPIENT = 'riotcoder@profullstack.com';

async function main() {
  if (!emailEnabled()) throw new Error('RSSAmp email transport is not configured');

  const db = connect();
  try {
    const now = new Date();
    const at = nextSlot(now, slotConfig());
    const week = isoWeek(at);
    const until = at.toISOString();
    const since = new Date(at.getTime() - 7 * 86_400_000).toISOString();
    const data = await newsletter.digestData(db, { since, until });
    const issue = renderIssue(data, { week, origin: siteOrigin() });
    if (!issue) throw new Error(`No weekly listing signals are available for ${week}`);

    const { rows } = await db.execute({
      sql: 'select id from users where lower(email) = lower(?) limit 1',
      args: [RECIPIENT],
    });
    const userId = rows[0]?.id == null ? 'weekly-digest-test' : String(rows[0].id);
    const token = rows[0]?.id == null ? 'weekly-digest-test-token-000000000000' : await newsletter.tokenFor(db, userId);
    const unsubscribe = unsubscribeUrl(siteOrigin(), userId, token);
    const result = await sendEmail({
      to: RECIPIENT,
      subject: `[TEST] ${issue.subject}`,
      text: issue.text.replaceAll('{{unsubscribe_url}}', unsubscribe),
      html: issue.html.replaceAll('{{unsubscribe_url}}', unsubscribe),
      headers: listHeaders(unsubscribe),
    });
    if (!result.ok) throw new Error(result.error || 'Test email did not send');

    console.log(JSON.stringify({
      to: RECIPIENT,
      week,
      subject: `[TEST] ${issue.subject}`,
      providerId: result.id ?? null,
      unsubscribeHeaders: Object.keys(listHeaders(unsubscribe)),
    }));
  } finally {
    db.close();
  }
}

main().catch((error) => {
  console.error(error?.message ?? error);
  process.exitCode = 1;
});
