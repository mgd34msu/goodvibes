/**
 * What runs in every document, frame and worker of a page before anything of the site's own. WebRTC, WebTransport and
 * service workers would reach the network past the check on each address, so they are switched off.
 *
 * Chromium itself runs it in a new frame before a script of the page can use that frame. Only a window that a page opens
 * has to get it from the page that opens it. Whatever is replaced can be changed and declared anew as in any browser:
 * scripts of pages do both, and the original can't be reached any more.
 */
export function newDocumentScript(tag: string): string {
  return `(() => {
  const TAG = Symbol.for(${JSON.stringify(tag)});
  const { defineProperty } = Object;
  const { apply } = Reflect;
  const Refusal = typeof DOMException === 'function' ? DOMException : Error;
  const reject = Promise.reject.bind(Promise);
  const refusal = (what) => new Refusal(what + ' is switched off in this browser.', 'SecurityError');
  // A worker gets part of what it has only after this has run. What is there by then stays.
  const isWorker = typeof document === 'undefined';
  const replace = (owner, name, value) => {
    if (!owner || owner[name]?.[TAG] === true) return;
    const isThere = typeof owner[name] === 'function';
    if (!isThere && !isWorker) return;
    defineProperty(value, TAG, { value: true });
    defineProperty(owner, name, isThere ? { value } : { value, writable: false, configurable: false });
    if (owner[name] !== value) throw new Error(name + ' could not be replaced.');
  };
  const prepare = (realm) => {
    for (const name of ['WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection']) {
      replace(realm, name, function () { throw refusal(name); });
    }
    replace(realm.ServiceWorkerContainer?.prototype, 'register', function register() { return reject(refusal('A service worker')); });
    const { open } = realm;
    replace(realm, 'open', function (...given) {
      const opened = apply(open, this, given);
      let isReachable = false;
      try { isReachable = Boolean(opened?.document); } catch { /* it shows another site */ }
      if (isReachable) {
        try {
          prepare(opened);
        } catch (err) {
          opened.close();
          throw err;
        }
      }
      return opened;
    });
  };
  prepare(globalThis);
})()`;
}
