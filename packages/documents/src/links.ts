/** Where links lead, written behind their words: `our offer <https://shop.example/offer>`. */

const LEADS_NOWHERE = /^(?:javascript|vbscript|data|cid|about|blob):/i;
/** Word and Excel take about 2,000 characters. A million links in a file can all go to the same place. */
const LONGEST_TARGET = 10_000;

const inOneLine = (href: string): string => href.replace(/[\t\r\n]+/g, '').trim()
  .replace(/[\s<>\0-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (sign) => encodeURIComponent(sign));

/** Where a link in a mail or on a page goes, as it is shown; undefined for one that leads nowhere outside of it. */
export function shownAddress(href: string): string | undefined {
  const address = inOneLine(href);
  if (LEADS_NOWHERE.test(address)) return undefined;
  if (/^mailto:[^?]+$/i.test(address)) return address.slice('mailto:'.length);
  if (/^[a-z][a-z0-9+.-]*:./i.test(address)) return address;
  if (address.startsWith('//')) return `https:${address}`;
  return /^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?:[/?#]|$)/u.test(address) ? address : undefined;
}

/**
 * Where a link in an Office file goes, also to another file beside it; undefined for one that only goes to another place in the
 * file itself. `place`: which place it goes to there.
 */
export function shownTarget(target: string, place = ''): string | undefined {
  if (target.length + place.length > LONGEST_TARGET) return `${inOneLine(target.slice(0, 200))}… (${target.length + place.length} characters)`;
  const address = inOneLine(place === '' || target.includes('#') ? target : `${target}#${place}`);
  if (address === '' || address.startsWith('#') || LEADS_NOWHERE.test(address)) return undefined;
  return shownAddress(address) ?? address;
}

/** Whether the text of a link is the address it goes to. */
export function saysItself(text: string, address: string): boolean {
  const plain = (raw: string): string => {
    const bare = raw.trim().replace(/^[<(]|[>)]$/g, '').replace(/^(?:https?:\/\/|mailto:|tel:)?(?:www\.)?/i, '').replace(/\/$/, '');
    try {
      return decodeURI(bare).toLowerCase();
    } catch {
      return bare.toLowerCase();
    }
  };
  return plain(text) === plain(address) || (/^tel:/i.test(address) && text.replace(/\D/g, '') === address.replace(/%20|\D/g, ''));
}

/** The words of a link with its address behind them, unless they say it themselves. */
export function withAddress(said: string, address: string): string {
  const words = said.trimEnd();
  if (saysItself(words, address)) return said;
  return `${words}${words === '' ? '' : ' '}<${address}>${said.slice(words.length)}`;
}

/** Where a field of Word goes, such as `HYPERLINK "https://shop.example" \l "offer"`; undefined for any other field. */
export function targetOfField(code: string): string | undefined {
  const [, said] = /^\s*HYPERLINK\s+(.*)$/is.exec(code) ?? [];
  let target = '';
  let place = '';
  /** What the next text is for. */
  let option = '';
  for (const [, named, quoted, plain = ''] of (said ?? '').matchAll(/\\([a-z])(?=[\s"]|$)|"((?:[^"\\]|\\.)*)"|(\S+)/gi)) {
    if (named !== undefined) {
      option = named.toLowerCase();
      continue;
    }
    const text = quoted === undefined ? plain : quoted.replace(/\\(.)/g, '$1');
    if (option === 'l') place = text;
    else if (option !== 'o' && option !== 't') target ||= text;
    option = '';
  }
  return shownTarget(target, place);
}

/** Where a formula of Excel goes, such as `HYPERLINK("https://shop.example","our offer")`, if it names the address itself. */
export function targetOfFormula(formula: string): string | undefined {
  const target = /^\s*HYPERLINK\(\s*"((?:[^"]|"")*)"\s*[,)]/i.exec(formula)?.[1];
  return target === undefined ? undefined : shownTarget(target.replaceAll('""', '"'));
}
