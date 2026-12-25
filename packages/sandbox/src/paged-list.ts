/** The size a page of a list may have. Entries can carry long descriptions. */
export const MAX_LIST_PAGE_BYTES = 16 * 1024 * 1024;

/** The longest cursor a list is asked with. The ones of GitLab and Jira are a few hundred characters long. */
export const MAX_LIST_CURSOR_CHARS = 8_192;

/** What a link asks for: `page=2&state=open` of `https://host/path?page=2&state=open`. */
export function queryOfLink(link: string): string | undefined {
  return URL.canParse(link, 'https://any.invalid') ? new URL(link, 'https://any.invalid').search.slice(1) || undefined : undefined;
}

/** What the next page asks for, from the `Link` header that GitHub, GitLab and Forgejo send. */
export function nextPageQuery(headers: Headers): string | undefined {
  const link = /<([^<>]*)>\s*(?:;[^,<]*)?;\s*rel="?next\b/i.exec(headers.get('link') ?? '')?.[1];
  return link === undefined ? undefined : queryOfLink(link);
}

/** The query for one page of a list: what `cursor` says, and `list` itself, which a cursor cannot change. */
export function pageQuery(list: Readonly<Record<string, string | readonly string[]>>, cursor: string): string {
  const query = new URLSearchParams(cursor);
  for (const [name, value] of Object.entries(list)) {
    query.delete(name);
    for (const one of typeof value === 'string' ? [value] : value) query.append(name, one);
  }
  return query.toString();
}
