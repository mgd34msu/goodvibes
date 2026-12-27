/*
 * The frame around a preview that comes through `worker.js`. It stays while the page in it changes, leads from the worker to
 * the window of the web app, and keeps what the browser keeps by the address of a page otherwise: the cookies. Those of
 * `localhost` would be the ones of every port, also of GoodVibes.
 */
{
  /** The web app goes by this number, because the browser may keep this from a version before or after its own. */
  const VERSION = 1;
  const APP = document.documentElement.dataset.app;
  const NOTE = '/.goodvibes/note';
  const { serviceWorker } = navigator;

  /** What the browser keeps for whoever has the address now. */
  let note = { owner: undefined, cookies: [] };
  let app;
  let isOver = false;
  const early = [];
  const others = new BroadcastChannel('goodvibes');

  /** Whose page this is for. Without it the app only looks whether all of this is here. */
  const FOR = new URLSearchParams(location.search).get('for') ?? undefined;
  const tell = (what) => parent.postMessage({ goodvibesFrame: { ...what, owner: FOR } }, APP);
  const toApp = (message, passed) => {
    if (app) app.postMessage(message, passed);
    else early.push([message, passed]);
  };

  const readNote = async () => (await (await caches.open('goodvibes')).match(NOTE))?.json();
  let written = Promise.resolve();
  const keepNote = () => {
    const kept = JSON.stringify(note);
    written = written.then(async () => (await caches.open('goodvibes')).put(NOTE, new Response(kept))).catch(() => {});
    return written;
  };

  // Cookies

  const isUnder = (path, at) => path === at || (path.startsWith(at) && (at.endsWith('/') || path[at.length] === '/'));
  const alive = (path) => note.cookies.filter((one) => (one.until === undefined || one.until > Date.now()) && isUnder(path, one.path));
  const textOf = (cookies) => cookies.toSorted((one, other) => other.path.length - one.path.length)
    .map(({ name, value }) => (name === '' ? value : `${name}=${value}`)).join('; ');

  function cookieIn(text, requestPath) {
    const [first = '', ...attributes] = text.split(';');
    const at = first.indexOf('=');
    const cookie = { name: first.slice(0, Math.max(at, 0)).trim(), value: first.slice(at + 1).trim(), path: requestPath.slice(0, Math.max(requestPath.lastIndexOf('/'), 1)), isHidden: false, until: undefined };
    if (cookie.name === '' && cookie.value === '') return undefined;
    let isAged = false;
    for (const attribute of attributes) {
      const [name = '', ...rest] = attribute.split('=');
      const value = rest.join('=').trim();
      switch (name.trim().toLowerCase()) {
        case 'path': if (value.startsWith('/')) cookie.path = value; break;
        case 'httponly': cookie.isHidden = true; break;
        case 'max-age':
          if (!/^-?\d+$/.test(value)) break;
          isAged = true;
          cookie.until = Number(value) <= 0 ? 0 : Date.now() + Number(value) * 1000;
          break;
        case 'expires': if (!isAged && !Number.isNaN(Date.parse(value))) cookie.until = Date.parse(value); break;
      }
    }
    return cookie;
  }

  function takeCookie(text, path, isFromScript) {
    const cookie = cookieIn(text, path);
    if (!cookie) return;
    const isSame = ({ name, path: at }) => name === cookie.name && at === cookie.path;
    // Of one that only the server may see, a script hears nothing, and it can't change it either.
    if (isFromScript && (cookie.isHidden || note.cookies.some((one) => isSame(one) && one.isHidden))) return;
    note.cookies = note.cookies.filter((one) => !isSame(one));
    if (cookie.until === undefined || cookie.until > Date.now()) note.cookies.push(cookie);
  }

  function changeCookies(texts, path, isFromScript = false) {
    for (const text of texts) takeCookie(text, path, isFromScript);
    others.postMessage({ owner: note.owner, cookies: note.cookies });
    void keepNote();
  }

  /** For the pages in this frame, see `page.js`. */
  window.goodvibes = {
    cookies: (path) => textOf(alive(path).filter(({ isHidden }) => !isHidden)),
    setCookie: (text, path) => changeCookies([text], path, true),
    socket: (asked, port) => toApp({ socket: { ...asked, cookie: textOf(alive(asked.path.split('?')[0])) } }, [port]),
    left: (page) => toApp({ left: page }, []),
  };

  // One owner after the other

  const done = (request) => new Promise((resolve) => {
    // Another window that still has it open gives it up by itself.
    for (const event of ['success', 'error', 'blocked']) request.addEventListener(event, resolve, { once: true });
  });

  /** Deletes what the page of another dev server has stored at this address. */
  async function empty() {
    localStorage.clear();
    await Promise.all([
      ...(await indexedDB.databases()).map(({ name }) => done(indexedDB.deleteDatabase(name))),
      ...(await caches.keys()).map((name) => caches.delete(name)),
      navigator.storage?.getDirectory?.().then(async (files) => {
        for await (const name of files.keys()) await files.removeEntry(name, { recursive: true });
      }).catch(() => { /* It has none. */ }),
    ]);
  }

  others.onmessage = ({ data: { owner, cookies } }) => {
    if (note.owner === undefined || isOver) return;
    if (owner === note.owner) {
      note.cookies = cookies ?? note.cookies;
      return;
    }
    isOver = true;
    document.body.replaceChildren();
    tell({ kind: 'taken' });
  };

  async function show({ path, isNewInTab }, port) {
    note = { owner: undefined, cookies: [], ...await readNote().catch(() => undefined) };
    others.postMessage({ owner: FOR });
    if (isNewInTab) sessionStorage.clear();
    if (note.owner !== FOR) {
      await empty();
      note = { owner: FOR, cookies: [] };
      await keepNote();
    }
    app = port;
    app.onmessage = ({ data }) => {
      changeCookies(data.cookies, data.path);
      app.postMessage({ kept: data.nth });
    };
    for (const [message, passed] of early.splice(0)) app.postMessage(message, passed);
    const page = document.createElement('iframe');
    page.title = 'Preview';
    page.src = path;
    document.body.replaceChildren(page);
  }

  addEventListener('message', ({ source, origin, data, ports }) => {
    if (source !== parent || origin !== APP || !data?.goodvibesOpen) return;
    show(data.goodvibesOpen, ports[0]).catch((err) => tell({ kind: 'failed', why: String(err) }));
  });

  async function begin() {
    if (!serviceWorker) throw new Error('This browser has no service workers here.');
    serviceWorker.addEventListener('message', ({ data, ports }) => {
      const { asked } = data;
      toApp(asked ? { ...data, asked: { ...asked, cookie: textOf(alive(asked.path.split('?')[0])) } } : data, [ports[0], ...(asked?.body ? [asked.body] : [])]);
    });
    const changed = () => new Promise((resolve) => { serviceWorker.addEventListener('controllerchange', resolve, { once: true }); });
    const registration = await serviceWorker.register('/.goodvibes/worker.js', { scope: '/' });
    if (registration.waiting && registration.active) {
      // Of another version than this page.
      const taken = changed();
      registration.waiting.postMessage('goodvibes:take-over');
      await taken;
      return location.reload();
    }
    if (!serviceWorker.controller) {
      const come = changed();
      registration.active?.postMessage('goodvibes:come');
      await come;
    }
    // Another window has brought a newer worker, which doesn't go with what is here.
    serviceWorker.addEventListener('controllerchange', () => {
      const page = document.querySelector('iframe')?.contentWindow?.location;
      tell({ kind: 'again', at: page?.pathname && page.pathname + page.search + page.hash });
    });
    serviceWorker.startMessages();
    tell({ kind: 'ready', version: VERSION });
  }

  tell({ kind: 'here' });
  begin().catch((err) => tell({ kind: 'failed', why: String(err) }));
}
