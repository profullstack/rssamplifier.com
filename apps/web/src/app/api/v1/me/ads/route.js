import { dataset } from '@rssamplifier/db';

import { db } from '../../../../../lib/db.js';
import { noStoreJson } from '../../../../../lib/newsletterApi.js';
import { callerOf } from '../../../../../lib/profileAuth.js';

export const dynamic = 'force-dynamic';

/**
 * Does this reader see ads? `{ adFree: true }` for an account holding a corpus
 * licence, the one thing sold here; visitors and free accounts see them. Asked
 * from the browser (lib/adGate.js) so that the cached pages stay cached.
 *
 * @param {Request} req
 */
export async function GET(req) {
  const caller = await callerOf(req);
  if (!caller.userId) return noStoreJson({ adFree: false });
  return noStoreJson({ adFree: Boolean(await dataset.activeGrant(db(), caller.userId)) });
}
