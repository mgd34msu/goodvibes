/**
 * Runs in the sandbox before the script, and gives back a function that tells what failed without the script noticing: promises
 * that were rejected and that nobody awaited or gave a `then`. Each comes with the call of a tool that it began with, if any.
 *
 * QuickJS asks a promise for its `constructor` whenever somebody takes it up: with `await`, `then`, `Promise.all` and the like.
 */
export const WATCH_PROMISES = `
  (() => {
    const P = Promise;
    const bound = (method) => Function.prototype.call.bind(method);
    const [then, get, set, has, add] = [P.prototype.then, WeakMap.prototype.get, WeakMap.prototype.set, WeakSet.prototype.has, WeakSet.prototype.add].map(bound);
    const filter = bound(Array.prototype.filter);
    const noticed = new WeakSet();
    const calls = new WeakMap();
    let failed = [];
    let mostFailed = 1000;
    let isOurs = false;
    const own = (promise, call) => {
      isOurs = true;
      try {
        then(promise, undefined, (error) => {
          const isObject = (typeof error === 'object' && error !== null) || typeof error === 'function';
          if (call !== undefined && isObject) set(calls, error, call);
          failed[failed.length] = { promise, error, call: call ?? (isObject ? get(calls, error) : undefined) };
          if (failed.length <= mostFailed) return;
          failed = unnoticed();
          mostFailed = failed.length + 1000;
        });
      } finally {
        isOurs = false;
      }
      return promise;
    };
    const unnoticed = () => filter(failed, ({ promise }) => !has(noticed, promise));
    const fixed = (holder, name, value) => Object.defineProperty(holder, name, { value, writable: false, configurable: false });
    Object.defineProperty(P.prototype, 'constructor', {
      get() {
        if (!isOurs) add(noticed, this);
        return P;
      },
      configurable: false,
    });
    fixed(P, Symbol.species, P);
    const plainThen = P.prototype.then;
    fixed(P.prototype, 'then', function (onDone, onFailed) { return own(then(this, onDone, onFailed)); });
    for (const name of ['all', 'allSettled', 'any', 'race', 'reject']) {
      const plain = bound(P[name]);
      P[name] = function (given) { return own(plain(this, given)); };
    }
    fixed(globalThis, '__gv_own', own);
    return unnoticed;
  })()
`;
