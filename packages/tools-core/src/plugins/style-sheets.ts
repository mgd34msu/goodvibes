/**
 * Where an address in a plugin's style sheet leads: a path from the sheet's own folder, or `undefined` for what is
 * in the sheet itself or on the page and stays as it is written.
 */
export function pathInStyleSheet(address: string, isImport: boolean): string | undefined {
  if (!isImport && /^(?:data:|#)/i.test(address)) return undefined;
  return /^(?:\.\.?\/|[/\\]|[a-z][a-z0-9+.-]*:)/i.test(address) ? address : `./${address}`;
}

function endOfDoctype(page: string): number {
  let at = 0;
  for (;;) {
    while (at < page.length && /\s/.test(page.charAt(at))) at += 1;
    if (!page.startsWith('<!--', at)) break;
    const end = page.indexOf('-->', at + 4);
    if (end < 0) return 0;
    at = end + 3;
  }
  if (page.slice(at, at + 9).toLowerCase() !== '<!doctype') return 0;
  return page.indexOf('>', at) + 1;
}

/** The page of a panel with the plugin's style sheet in it, before the page's own content and styles. */
export function pageWithStyleSheet(page: string, css: string): string {
  const at = endOfDoctype(page);
  return `${page.slice(0, at)}<style>${css.replace(/<\/(?=style)/gi, '<\\/')}</style>${page.slice(at)}`;
}
