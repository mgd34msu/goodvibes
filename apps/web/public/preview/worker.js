/*
 * The service worker of an address that GoodVibes has for previews of another computer. Nothing else is at that address:
 * what the page there asks for goes to the frame around it, from there to the window of the web app, and from there over the
 * connection of the app to the dev server. The browser keeps this, so it also works where the address can't be reached.
 *
 * The service puts `FILES` in front: the answers for the paths of GoodVibes itself, by path.
 */
const FRAME = '/.goodvibes/frame';
const WAIT = '/.goodvibes/wait';
/** Where the frame notes who has the address. */
const NOTE = '/.goodvibes/note';
/** Chromium gives an event of a worker five minutes, but a page without a worker waits for an answer as long as it takes. */
const LATER_MS = 4 * 60_000;
/** So much of an answer lies here before the page has read it. */
const ROOM_BYTES = 256 * 1024;

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  if (event.data === 'goodvibes:take-over') void self.skipWaiting();
  // A browser that was told to load everything anew leaves the worker out.
  if (event.data === 'goodvibes:come') event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Opened by itself this is no preview. Another program can have the port by now.
  if (request.mode === 'navigate' && request.destination === 'document') return;
  const own = FILES[url.pathname];
  if (own) event.respondWith(new Response(own.body, { status: own.status, headers: own.headers }));
  else if (url.pathname === WAIT || !url.pathname.startsWith('/.goodvibes/')) event.respondWith(handOver(event, url));
});

/**
 * Any frame does that leads to the dev server which has this address now: several windows of the app can show it. One that is
 * in front answers for sure. A frame says in its own address who it is for; one that only looks is for nobody.
 */
async function frameNow() {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const frames = all.flatMap((client) => {
    const { pathname, searchParams } = new URL(client.url);
    const owner = pathname === FRAME ? searchParams.get('for') : null;
    return owner === null ? [] : [{ client, owner }];
  });
  let owner = frames[0]?.owner;
  if (frames.some((one) => one.owner !== owner)) owner = (await (await (await caches.open('goodvibes')).match(NOTE))?.json())?.owner;
  const own = frames.flatMap((one) => (one.owner === owner ? [one.client] : []));
  return own.find((one) => one.visibilityState === 'visible') ?? own[0];
}

async function handOver(event, url) {
  const { request } = event;
  const asker = event.clientId ? await self.clients.get(event.clientId) : undefined;
  const frame = asker?.frameType === 'top-level' ? undefined : await frameNow();
  if (!frame) return fetch(request);

  const { port1: here, port2: there } = new MessageChannel();
  const answer = answerAt(here);
  const again = url.pathname === WAIT ? url.searchParams.get('id') : null;
  const id = again ?? crypto.randomUUID();
  if (again === null) {
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
    const { method, mode, destination, referrer } = request;
    const asked = { method, mode, destination, referrer, path: url.pathname + url.search, headers: [...request.headers], body };
    frame.postMessage({ asked, id }, body ? [there, body] : [there]);
  } else {
    frame.postMessage({ again: id }, [there]);
  }
  request.signal.addEventListener('abort', () => here.postMessage({ stop: true }));

  // The app then keeps the answer until this browser asks again, as it does by itself after a redirect.
  const timer = setTimeout(() => here.postMessage({ later: true }), LATER_MS);
  const head = await answer.head;
  clearTimeout(timer);
  if (head.isLater) return Response.redirect(`${WAIT}?id=${id}`, 303);
  if (head.isBroken) return Response.error();
  return responseTo(request, url, head, answer.body);
}

/** What the app says at the other end of this port: a head, then the pieces, each with as much as there is room for. */
function answerAt(port) {
  let into;
  let untold = 0;
  let said;
  const head = new Promise((resolve) => { said = resolve; });
  const tell = () => {
    if (untold > 0) port.postMessage({ took: untold });
    untold = 0;
  };
  const body = new ReadableStream({
    start(controller) { into = controller; },
    pull: tell,
    cancel() { port.postMessage({ stop: true }); },
  }, new ByteLengthQueuingStrategy({ highWaterMark: ROOM_BYTES }));
  port.onmessage = ({ data }) => {
    try {
      if (data.head) {
        said(data.head);
      } else if (data.piece) {
        untold += data.piece.byteLength;
        into.enqueue(data.piece);
        if (into.desiredSize > 0) tell();
      } else {
        said({ isBroken: true });
        if (data.isBroken) into.error(new TypeError('The connection broke.'));
        else into.close();
        port.close();
      }
    } catch {
      // The page has stopped reading.
    }
  };
  return { head, body };
}

function responseTo(request, url, { status, headers: list }, content) {
  const headers = new Headers(list);
  let body = content;
  // Nobody has asked for it packed. A browser unpacks only what has come over its own connection.
  const packed = headers.get('content-encoding')?.trim().toLowerCase();
  if (packed === 'gzip' || packed === 'deflate') {
    headers.delete('content-encoding');
    body = changed(headers, body, new DecompressionStream(packed));
  }
  const to = headers.get('location');
  if (to !== null && [301, 302, 303, 307, 308].includes(status)) return Response.redirect(new URL(to, url), status);
  if ([101, 204, 205, 304].includes(status) || request.method === 'HEAD') return new Response(null, { status, headers });
  const type = headers.get('content-type') ?? '';
  if (request.mode === 'navigate' && /^\s*(?:text\/html|application\/xhtml\+xml)/i.test(type)) {
    const nonce = allowScript(headers);
    return new Response(changed(headers, body, withScript(nonce)), { status, headers });
  }
  // A worker has no window around it, but it may open sockets too.
  if (['worker', 'sharedworker'].includes(request.destination) && status < 300) return new Response(changed(headers, body, behind(`${FILES['/.goodvibes/page.js'].body}\n`)), { status, headers });
  return new Response(body, { status, headers });
}

function changed(headers, body, change) {
  headers.delete('content-length');
  return body.pipeThrough(change);
}

/** A page can say which scripts may run in it. The one of GoodVibes has to, and gets a nonce where the page has one. */
function allowScript(headers) {
  const said = headers.get('content-security-policy');
  if (said === null) return '';
  let nonce = '';
  const source = `${self.location.origin}/.goodvibes/page.js`;
  const policies = said.split(',').map((policy) => {
    const rules = policy.split(';');
    const at = ['script-src-elem', 'script-src', 'default-src'].map((name) => rules.findIndex((rule) => rule.trim().toLowerCase().split(/\s+/)[0] === name)).find((index) => index >= 0);
    if (at === undefined) return policy;
    const [name, ...sources] = rules[at].trim().split(/\s+/);
    const own = /'nonce-([^']+)'/.exec(rules[at])?.[1];
    if (own !== undefined) nonce = own;
    const more = [name, ...sources.filter((one) => one.toLowerCase() !== "'none'"), source].join(' ');
    // Only for scripts, not for all that is under the default
    return name.toLowerCase() === 'default-src' ? [...rules, ` script-src${more.slice(name.length)}`].join(';') : rules.with(at, ` ${more}`).join(';');
  });
  headers.set('content-security-policy', policies.join(','));
  return nonce;
}

const latin1 = (bytes) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
const bytesOf = (text) => Uint8Array.from(text, (char) => char.charCodeAt(0));

/** Puts `text` in front of everything else. */
function behind(text) {
  return new TransformStream({ start: (out) => out.enqueue(new TextEncoder().encode(text)) });
}

/** Puts the script of GoodVibes before every other one. Before the doctype it would change how the page is laid out. */
function withScript(nonce) {
  const script = `<script src="/.goodvibes/page.js"${nonce === '' ? '' : ` nonce="${nonce.replace(/[^\w+/=-]/g, '')}"`}></script>`;
  let begin = '';
  let isIn = false;
  const put = (out, at) => {
    isIn = true;
    out.enqueue(bytesOf(begin.slice(0, at) + script + begin.slice(at)));
  };
  return new TransformStream({
    transform(piece, out) {
      if (isIn) return out.enqueue(piece);
      begin += latin1(piece);
      const doctype = /^(?:\xEF\xBB\xBF)?(?:\s|<!--[^]*?-->)*<!doctype[^>]*>/i.exec(begin);
      if (doctype) return put(out, doctype[0].length);
      // Something else has begun
      if (/^(?:\xEF\xBB\xBF)?(?:\s|<!--[^]*?-->)*<(?!!)[^]/.test(begin) || begin.length > 65_536) put(out, begin.startsWith('\xEF\xBB\xBF') ? 3 : 0);
    },
    flush(out) { if (!isIn) put(out, 0); },
  });
}
