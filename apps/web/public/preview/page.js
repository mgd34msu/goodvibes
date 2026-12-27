/*
 * Runs first in every page and every worker of a preview that comes through `worker.js`. What passes by a service worker it
 * hands to the frame around the page: sockets to the page's own address, and the cookies.
 */
(function goodvibes() {
  const own = globalThis;
  const isPage = typeof document !== 'undefined';
  const { origin } = own.location;
  const TO_SOCKETS = 'goodvibes:sockets';

  /** The frame. A page can have pages of its own in it. */
  const frameAround = () => {
    for (let one = own; one !== one.parent;) {
      one = one.parent;
      try {
        if (one.goodvibes) return one.goodvibes;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };
  const frame = isPage ? frameAround() : undefined;
  // Opened by itself this is no preview.
  if (isPage && !frame) return;

  /** Sockets end with their page, and those of its workers too. */
  const page = isPage ? crypto.randomUUID() : undefined;
  if (isPage) addEventListener('pagehide', () => frame.left(page));
  /** The ways out of here, the newest first, each with the sockets that go by it. A worker has one by each page that uses it. */
  const ways = isPage ? [{ pass: (asked, port) => frame.socket({ ...asked, page }, port), sockets: new Set() }] : [];
  /** What is wanted before there is a way. */
  const early = [];
  let hearPage = () => {};
  /** Hands over what is wanted, with a port for all that is said on the socket. */
  const handOver = (asked, port, socket) => {
    const [way] = ways;
    if (!way) {
      early.push([asked, port, socket]);
      hearPage();
      return;
    }
    if (socket) way.sockets.add(socket);
    way.pass(asked, port);
  };

  if (!isPage) {
    /** A page says first where to. Nothing else here hears of it. */
    const hearFirst = (from) => from.addEventListener('message', function first(event) {
      if (event.data !== TO_SOCKETS) return;
      from.removeEventListener('message', first);
      event.stopImmediatePropagation();
      const [out] = event.ports;
      const way = { pass: (asked, port) => out.postMessage(asked, [port]), sockets: new Set() };
      ways.unshift(way);
      // The page is gone. The next sockets go by another one.
      out.onmessage = () => {
        ways.splice(ways.indexOf(way), 1);
        for (const socket of way.sockets) HandedSocket.break(socket);
      };
      for (const one of early.splice(0)) handOver(...one);
    });
    if (typeof SharedWorkerGlobalScope === 'undefined') {
      hearFirst(own);
    } else {
      own.addEventListener('connect', ({ ports: [port] }) => {
        hearFirst(port);
        // The script lets the messages of a page come once it is ready for them. It may not want any, but a socket needs the first.
        hearPage = () => setTimeout(() => port.start());
        if (early.length > 0) hearPage();
      });
    }
  }

  const Real = own.WebSocket;

  class HandedSocket extends EventTarget {
    static isOne = (one) => #port in one;
    static break = (one) => one.#hear({ closed: { code: 1006, reason: '', wasClean: false, isFailed: true } });
    url = '';
    readyState = 0;
    bufferedAmount = 0;
    extensions = '';
    protocol = '';
    binaryType = 'blob';
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;
    #port;
    /** A blob has to be read before it can go, and nothing may overtake it. */
    #sent = Promise.resolve();

    constructor(url, protocols) {
      super();
      this.url = url.href.split('#')[0];
      const { port1, port2 } = new MessageChannel();
      this.#port = port1;
      port1.onmessage = ({ data }) => this.#hear(data);
      handOver({ path: url.pathname + url.search, protocols }, port2, this);
    }

    #hear({ opened, message, closed }) {
      if (this.readyState === 3) return;
      if (opened) {
        this.readyState = 1;
        this.protocol = opened.protocol;
        this.#say(new Event('open'));
      } else if (closed) {
        this.readyState = 3;
        for (const { sockets } of ways) sockets.delete(this);
        this.#port.close();
        if (closed.isFailed) this.#say(new Event('error'));
        this.#say(new CloseEvent('close', closed));
      } else {
        const data = typeof message === 'string' || this.binaryType === 'arraybuffer' ? message : new Blob([message]);
        this.#say(new MessageEvent('message', { data, origin: new URL(this.url).origin }));
      }
    }

    #say(event) {
      const handler = this[`on${event.type}`];
      if (typeof handler === 'function') {
        try {
          handler.call(this, event);
        } catch (err) {
          reportError(err);
        }
      }
      this.dispatchEvent(event);
    }

    send(message) {
      if (this.readyState === 0) throw new DOMException('Still in CONNECTING state.', 'InvalidStateError');
      if (this.readyState > 1) return;
      // What is sent is what it is now, whatever becomes of it afterwards.
      const copy = message instanceof ArrayBuffer ? message.slice(0)
        : ArrayBuffer.isView(message) ? new Uint8Array(message.buffer, message.byteOffset, message.byteLength).slice().buffer
          : message instanceof Blob ? message : String(message);
      this.#sent = this.#sent.then(async () => this.#port.postMessage({ message: copy instanceof Blob ? await copy.arrayBuffer() : copy }));
    }

    close(code, reason = '') {
      if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) throw new DOMException(`The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`, 'InvalidAccessError');
      if (this.readyState > 1) return;
      this.readyState = 2;
      this.#sent = this.#sent.then(() => this.#port.postMessage({ close: { code, reason: String(reason) } }));
    }
  }
  // They are sockets of the browser for whoever asks with `instanceof`, or makes a class of its own from that one.
  for (const name of ['send', 'close']) {
    const real = Real.prototype[name];
    const handed = HandedSocket.prototype[name];
    Real.prototype[name] = function (...args) { return (HandedSocket.isOne(this) ? handed : real).apply(this, args); };
  }

  own.WebSocket = new Proxy(Real, {
    construct(target, args, newTarget) {
      let url;
      try {
        url = new URL(args[0], own.location.href);
      } catch {
        return Reflect.construct(target, args, newTarget);
      }
      url.protocol = url.protocol.replace(/^http/, 'ws');
      // A worker from a blob has an origin too, but no host.
      const isOwn = url.host === new URL(origin).host && /^wss?:$/.test(url.protocol);
      return isOwn ? Reflect.construct(HandedSocket, [url, [args[1] ?? []].flat().map(String)], newTarget) : Reflect.construct(target, args, newTarget);
    },
  });

  // The scripts of workers that come from the address have this in front already. Those that a page has made itself get it here.
  const made = new Map();
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = (what) => {
    const url = createObjectURL.call(URL, what);
    if (what instanceof Blob) made.set(url, what);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    made.delete(String(url));
    revokeObjectURL.call(URL, url);
  };
  for (const name of ['Worker', 'SharedWorker']) {
    if (!own[name]) continue;
    own[name] = new Proxy(own[name], {
      construct(target, [address, ...more], newTarget) {
        const base = isPage ? document.baseURI : own.location.href;
        const url = URL.canParse(address, base) ? new URL(address, base) : undefined;
        const script = made.get(url?.href);
        const from = script ? createObjectURL.call(URL, new Blob([`(${goodvibes})();\n`, script], { type: script.type || 'text/javascript' })) : address;
        const worker = Reflect.construct(target, [from, ...more], newTarget);
        if (script || (url?.origin === origin && url.protocol !== 'blob:')) {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data, ports }) => handOver(data, ports[0]);
          (worker.port ?? worker).postMessage(TO_SOCKETS, [port2]);
          if (isPage) addEventListener('pagehide', () => port1.postMessage('gone'), { once: true });
        }
        return worker;
      },
    });
  }
  if (!isPage) return;

  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get: () => frame.cookies(location.pathname),
    set: (text) => frame.setCookie(String(text), location.pathname),
  });
  // The other way to the cookies would go past the frame. Not every browser has it, so pages can do without.
  if ('cookieStore' in window) Object.defineProperty(window, 'cookieStore', { configurable: true, value: undefined });

  // There is one worker for an address, and that is the one of GoodVibes.
  const { serviceWorker } = navigator;
  const instead = {
    controller: null,
    ready: new Promise(() => {}),
    register: () => Promise.reject(new TypeError('Failed to register a ServiceWorker: The script could not be loaded in a preview of GoodVibes.')),
    getRegistration: () => Promise.resolve(undefined),
    getRegistrations: () => Promise.resolve([]),
    startMessages: () => {},
  };
  if (serviceWorker) {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: new Proxy(serviceWorker, {
        get(target, name) {
          if (name in instead) return instead[name];
          const value = Reflect.get(target, name, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
        set: (target, name, value) => Reflect.set(target, name, value, target),
      }),
    });
  }
  const keys = caches.keys.bind(caches);
  caches.keys = async () => (await keys()).filter((name) => name !== 'goodvibes');
})();
