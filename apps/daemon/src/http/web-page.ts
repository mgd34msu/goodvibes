/**
 * The page of the web app. It finds its files next to itself, so it opens only at the root of the service, whatever
 * path a proxy has in front of that.
 */
import { createHash } from 'node:crypto';
import { securityHeaders } from '../auth-principals.ts';

/**
 * Some proxies, such as Tailscale's, answer https://example.com/garden without sending the browser to the address with
 * the slash. Nothing that arrives here tells the two apart, so the page goes there itself before it asks for a file. It
 * has to be loaded from there: the service worker, and with it notifications, only counts for a page that was.
 */
const SLASH_SCRIPT = String.raw`/(\/|\/index\.html)$/.test(location.pathname)||(stop(),location.replace(location.pathname+"/"+location.search+location.hash))`;
const SCRIPT_HASH = `sha256-${createHash('sha256').update(SLASH_SCRIPT).digest('base64')}`;

export const withSlashScript = (html: string): string => html.replace(/<head[^>]*>/i, (head) => `${head}<script>${SLASH_SCRIPT}</script>`);

export function pageHeaders(): Record<string, string> {
  const { 'content-security-policy': policy = '', ...headers } = securityHeaders();
  return { ...headers, 'content-security-policy': policy.replace("script-src 'self'", `script-src 'self' '${SCRIPT_HASH}'`) };
}

/** From an address of the service to its root, as the browser resolves it, so that a path of a proxy in front stays. */
export const rootFrom = (pathname: string): string => '../'.repeat(pathname.split('/').length - 2) || './';

/** Where the browser is sent from any other address. The token of a link goes on behind the `#`, which nobody else gets to see. */
export function pageAddress({ pathname, search }: Pick<URL, 'pathname' | 'search'>): string {
  const [, first, token] = pathname.split('/');
  return `${rootFrom(pathname)}${search}${first === 'share' && token ? `#/share/${token}` : ''}`;
}
