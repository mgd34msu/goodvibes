/** What advertisers and mailing tools add to a link to follow the reader; the page is the same without it. */
const TRACKING_KEY_RE = /^(?:utm_\w+|gclid|gclsrc|dclid|gbraid|wbraid|fbclid|msclkid|yclid|ysclid|twclid|ttclid|li_fat_id|igsh|igshid|mc_cid|mc_eid|_hsenc|_hsmi|__hstc|__hssc|__hsfp|mkt_tok|vero_id|vero_conv|oly_anon_id|oly_enc_id|_openstat|wickedid|rb_clickid|srsltid)$/i;

/** Takes the tracking parts out of a link and leaves every other character as it was written. */
export function dropLinkTracking(link: string): string {
  const parts = /^([^?#]*)\?([^#]*)(.*)$/s.exec(link);
  if (!parts) return link;
  const [, page = '', query = '', fragment = ''] = parts;
  const pieces = query.split('&');
  const kept = pieces.filter((piece) => !TRACKING_KEY_RE.test(piece.split('=', 1)[0]!));
  if (kept.length === pieces.length) return link;
  return `${page}${kept.length > 0 ? `?${kept.join('&')}` : ''}${fragment}`;
}

/** The address of a web page from a browser's history or bookmarks, and the site it belongs to. Null for anything else. */
export function readHistoryUrl(rawUrl: string): { readonly url: string; readonly domain: string } | null {
  if (!URL.canParse(rawUrl.trim())) return null;
  // The form browsers store in their history: a page that is also a bookmark is found to be the same one
  const page = new URL(rawUrl.trim());
  if (page.protocol !== 'http:' && page.protocol !== 'https:') return null;
  return { url: page.href, domain: page.hostname };
}
