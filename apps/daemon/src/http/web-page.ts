/**
 * The page of the web app. It finds its files next to itself, so it opens only at the root of the service, whatever
 * path a proxy has in front of that.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { securityHeaders } from '../auth-principals.ts';

/**
 * What the page does before any of its files is there.
 *
 * Some proxies, such as Tailscale's, answer https://example.com/garden without sending the browser to the address with
 * the slash. Nothing that arrives here tells the two apart, so the page goes there itself before it asks for a file. It
 * has to be loaded from there: the service worker, and with it notifications, only counts for a page that was.
 *
 * When the service goes away while the page opens, as during a restart, a file of it is missing and nothing of the app
 * starts, or it starts without its styles. The page then says so and loads itself again once all its files can be had, or
 * once it names other ones after an update. Files that the app asks for later have an `onerror` of their own.
 */
const FIRST_SCRIPT = String.raw`if(/(\/|\/index\.html)$/.test(location.pathname)){
let isWaiting=false;
addEventListener("error",({target})=>{
if(isWaiting||target.onerror||!target.matches?.("script[src],link[rel=stylesheet]"))return;
isWaiting=true;
const root=document.getElementById("root");
if(root&&!root.hasChildNodes())root.innerHTML='<p role="status" style="font-family:system-ui,sans-serif;margin:2rem">GoodVibes is not answering right now. This page opens by itself as soon as it does.</p>';
const get=(address,cache)=>fetch(address,{cache}).then((answer)=>answer.ok?answer:Promise.reject());
const files=[...document.querySelectorAll("script[src],link[rel=stylesheet],link[rel=modulepreload]")].map((file)=>file.src||file.href);
const look=()=>get(location.pathname,"no-store").then((answer)=>answer.text())
.then((page)=>files.every((file)=>page.includes(file.split("/").pop()))
&&Promise.all(files.map((file)=>get(file).then(({headers})=>/script|css/.test(headers.get("content-type"))||Promise.reject()))))
.then(()=>location.reload(),wait);
const wait=()=>{setTimeout(look,1000)};
wait();
},true);
}else{stop();location.replace(location.pathname+"/"+location.search+location.hash)}`;
const SCRIPT_HASH = `sha256-${createHash('sha256').update(FIRST_SCRIPT).digest('base64')}`;

export const withFirstScript = (html: string): string => html.replace(/<head[^>]*>/i, (head) => `${head}<script>${FIRST_SCRIPT}</script>`);

/**
 * At Cloudflare a preview has a name beside that of the page, which can be made while the page is open. A browser that
 * comes there for the first time is sent through the address where Cloudflare signs people in.
 */
function namesBeside(hostname: string): readonly string[] {
  const [, ...parent] = hostname.split('.');
  return [hostname, ...(parent.length > 1 ? [parent.join('.')] : []), 'cloudflareaccess.com'].map((domain) => `https://*.${domain}`);
}

/** Otherwise previews are at the same computer as the page, each at a port of its own. A rule can't name an IPv6 address. */
export function pageHeaders(headers: Headers): Record<string, string> {
  const host = headers.get('host');
  const hostname = host !== null && URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname : '';
  const previews = hostname.startsWith('[') ? ['http:']
    : /^[a-z0-9._-]+$/.test(hostname) ? [`http://${hostname}:*`, ...(headers.has('cf-ray') ? namesBeside(hostname) : [])] : [];
  const { 'content-security-policy': policy = '', ...others } = securityHeaders(previews);
  return { ...others, 'content-security-policy': policy.replace("script-src 'self'", `script-src 'self' '${SCRIPT_HASH}'`) };
}

const NO_WEB_APP = 'The files of the web app are missing on the computer GoodVibes runs on, so no browser can open it. Update GoodVibes there, or install it again.';

/** Undefined when a browser can open the web app here. */
export const whyNoWebApp = (webDistDir: string | undefined): string | undefined =>
  (webDistDir && existsSync(join(webDistDir, 'index.html')) ? undefined : NO_WEB_APP);

/** In place of the web app while its files are missing. */
export function answerWithoutWebApp({ headers }: Pick<Request, 'headers'>): Response {
  const isForPerson = headers.get('accept')?.includes('text/html');
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>GoodVibes</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:36em;margin:20vh auto;padding:0 1em}</style></head>
<body><p>${NO_WEB_APP}</p></body></html>`;
  return new Response(isForPerson ? page : NO_WEB_APP, {
    status: 404,
    headers: { ...securityHeaders(), 'cache-control': 'no-store', 'content-type': `text/${isForPerson ? 'html' : 'plain'}; charset=utf-8` },
  });
}

/** From an address of the service to its root, as the browser resolves it, so that a path of a proxy in front stays. */
export const rootFrom = (pathname: string): string => '../'.repeat(pathname.split('/').length - 2) || './';

/** Where the browser is sent from any other address. The token of a link goes on behind the `#`, which nobody else gets to see. */
export function pageAddress({ pathname, search }: Pick<URL, 'pathname' | 'search'>): string {
  const [, first, token] = pathname.split('/');
  return `${rootFrom(pathname)}${search}${first === 'share' && token ? `#/share/${token}` : ''}`;
}
