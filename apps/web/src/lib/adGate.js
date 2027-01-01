import { SIGNED_IN_HINT_COOKIE } from './signedInHint.js';

/**
 * Whether this browser's reader is a paying account, which sees no ads.
 *
 * Decided in the browser because most pages here are shared between readers.
 * A browser without the signed-in hint is a visitor and costs no request; a
 * signed-in one asks once per page load. When the answer cannot be had, a
 * signed-in reader gets no ad rather than one they may have paid not to see.
 *
 * @param {{ cookie?: string, fetch?: typeof fetch }} [deps]
 * @returns {Promise<boolean>}
 */
export async function askAdFree({ cookie = document.cookie, fetch: get = fetch } = {}) {
  if (!cookie.split('; ').includes(`${SIGNED_IN_HINT_COOKIE}=1`)) return false;
  try {
    const res = await get('/api/v1/me/ads', { cache: 'no-store' });
    return res.ok ? (await res.json()).adFree !== false : true;
  } catch {
    return true;
  }
}

let asked = null;

/** askAdFree(), once per page load however many units are on the page. */
export function adFree() {
  asked ??= askAdFree();
  return asked;
}
