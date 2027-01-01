import { firstChars } from '@goodvibes/contracts';
import { fromScriptValue, numberForJson, toScriptValue } from '@goodvibes/redaction';
import type { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten-core';

/**
 * Copies values between a QuickJS script and GoodVibes: what a script stores, passes to a tool, prints or returns, and
 * what it gets back. A copy is complete, or `onMissing` and `onLeftOut` are told what isn't in it.
 */

/** Never taken over from a script. */
export const FORBIDDEN_DUMP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const MAX_DEPTH = 100;
const MAX_PROMISE_DEPTH = 8;
const DEFAULT_MAX_STRING_CHARS = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_CHARS = 4 * 1024 * 1024;
const DEFAULT_MAX_VALUES = 100_000;
/** What comes of a text that is too long, for the log. That keeps less of a line, and looks through all it gets for keys. */
const BEGINNING_CHARS = 64 * 1024;
/** Marks the places of `fromJson` that hold the digits of a BigInt. */
const BIG_PLACE = 4;
/** Marks those that hold the number of a long text, which is passed by itself. */
const TEXT_PLACE = 5;
/** Within JSON, a text takes its room in the sandbox twice until it is read. From here on it is passed by itself. */
const LONG_TEXT_CHARS = 512 * 1024;

/** The sandbox's own functions, fetched before any code of the script can replace them. */
export interface QuickJsIntrinsics {
  /**
   * How long a list is, or the names of what an object has. Not `ctx.getOwnPropertyNames`: each call of it takes more off the
   * sandbox's count of used memory than it had added, and after some thousand calls it believes that it has no memory left.
   */
  readonly look: QuickJSHandle;
  /** Text to JSON text. */
  readonly toJson: QuickJSHandle;
  /** JSON text to a value, with the places that hold something JSON doesn't have, and the long texts. */
  readonly fromJson: QuickJSHandle;
  /** The first characters of a text. */
  readonly begin: QuickJSHandle;
  readonly dispose: () => void;
}

/** Whole numbers with more digits than a JavaScript number holds are BigInts in the script, and JSON has them as numbers. */
const INTRINSICS = `(() => {
  const { isArray } = Array;
  const { keys, defineProperty } = Object;
  const { hasOwnProperty, isPrototypeOf } = Object.prototype;
  const anyError = Error.prototype;
  const ofErrors = ['name', 'message', 'errors', 'cause'];
  const { parse, stringify } = JSON;
  const Big = BigInt;
  const { toString } = BigInt.prototype;
  const { includes: isIn } = Array.prototype;
  const { includes, replace, slice } = String.prototype;
  const call = Function.prototype.call.bind(Function.prototype.call);
  const odd = [undefined, NaN, Infinity, -Infinity];
  const bigInJson = /"\\\\u0001(-?[0-9]+)n"/g;
  const set = (at, name, value) => defineProperty(at, name, { value, writable: true, enumerable: false, configurable: true });
  set(BigInt.prototype, 'toJSON', function toJSON() { return '\\u0001' + call(toString, this) + 'n'; });
  set(JSON, 'stringify', (value, replacer, space) => {
    const text = stringify(value, replacer, space);
    return typeof text === 'string' && call(includes, text, '"\\\\u0001') ? call(replace, text, bigInJson, '$1') : text;
  });
  return [(value) => {
    if (isArray(value)) return value.length;
    const names = keys(value);
    if (!call(isPrototypeOf, anyError, value)) return names;
    // An error keeps these to itself. It doesn't always have the last two.
    const all = ['name', 'message'];
    for (let i = 2; i < ofErrors.length; i += 1) if (call(hasOwnProperty, value, ofErrors[i])) all[all.length] = ofErrors[i];
    for (let i = 0; i < names.length; i += 1) if (!call(isIn, ofErrors, names[i])) all[all.length] = names[i];
    return all;
  }, (text) => stringify(text), (text, places, ...texts) => {
    const value = parse(text);
    const list = parse(places);
    for (let i = 0; i < list.length; i += 1) {
      const path = list[i];
      let at = value;
      for (let k = 1; k < path.length - 1; k += 1) at = at[path[k]];
      const last = path[path.length - 1];
      at[last] = path[0] === ${BIG_PLACE} ? Big(at[last]) : path[0] === ${TEXT_PLACE} ? texts[at[last]] : odd[path[0]];
    }
    return value;
  }, (text, chars) => call(slice, text, 0, chars)];
})()`;

export function captureQuickJsIntrinsics(ctx: QuickJSContext): QuickJsIntrinsics {
  const res = ctx.evalCode(INTRINSICS, '<bootstrap-values>');
  if (res.error) {
    res.error.dispose();
    throw new Error('The script sandbox could not be prepared');
  }
  const all = [0, 1, 2, 3].map((i) => ctx.getProp(res.value, i)) as [QuickJSHandle, QuickJSHandle, QuickJSHandle, QuickJSHandle];
  res.value.dispose();
  const [look, toJson, fromJson, begin] = all;
  return {
    look,
    toJson,
    fromJson,
    begin,
    dispose: () => {
      for (const handle of all) if (handle.alive) handle.dispose();
    },
  };
}

/** A value didn't fit into the script's memory, or the script was stopped while it came. */
export class NotPassedOnError extends Error {}

export function assertQuickJsAllocated(ctx: QuickJSContext, handle: QuickJSHandle): QuickJSHandle {
  if (ctx.typeof(handle) === 'unknown') {
    try { handle.dispose(); } catch { /* ignore */ }
    throw new NotPassedOnError('QuickJS allocation failed (out of memory)');
  }
  return handle;
}

/** Places of `fromJson`: which value of `odd` belongs there, `BIG_PLACE` or `TEXT_PLACE`, then the way to it. */
type OddPlace = readonly [number, ...(string | number)[]];

/** Passed directly, a text ends at the first NUL, and half characters become other signs. */
const canGoDirectly = (text: string): boolean => !text.includes('\0') && text.isWellFormed();

/** Makes a value in the script that the script can use and change like one of its own. */
export function toQuickJsValue(ctx: QuickJSContext, given: unknown, intrinsics: QuickJsIntrinsics): QuickJSHandle {
  const value = toScriptValue(given);
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  if (typeof value === 'boolean') return value ? ctx.true : ctx.false;
  if (typeof value === 'number') return assertQuickJsAllocated(ctx, ctx.newNumber(value));
  if (typeof value === 'bigint') return assertQuickJsAllocated(ctx, ctx.newBigInt(value));
  if (typeof value !== 'object') {
    const text = String(value);
    if (canGoDirectly(text)) return assertQuickJsAllocated(ctx, ctx.newString(text));
    return fromJson(ctx, JSON.stringify(text), '[]', [], intrinsics);
  }
  const places: OddPlace[] = [];
  const longTexts: string[] = [];
  const path: (string | number)[] = [];
  const ancestors = new Set<object>();
  const plain = (v: unknown): unknown => {
    if (typeof v === 'string' && v.length >= LONG_TEXT_CHARS && canGoDirectly(v)) {
      places.push([TEXT_PLACE, ...path]);
      return longTexts.push(v) - 1;
    }
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) {
      places.push([v === undefined ? 0 : Number.isNaN(v) ? 1 : v > 0 ? 2 : 3, ...path]);
      return null;
    }
    if (typeof v === 'number') return numberForJson(v);
    if (typeof v === 'bigint') places.push([BIG_PLACE, ...path]);
    if (typeof v !== 'object') return String(v);
    if (ancestors.has(v)) return '[Circular]';
    if (path.length >= MAX_DEPTH) throw new Error(`The value is nested more than ${MAX_DEPTH} levels deep`);
    ancestors.add(v);
    let copy: unknown;
    if (Array.isArray(v)) {
      const list: unknown[] = [];
      for (let i = 0; i < v.length; i += 1) {
        path.push(i);
        list.push(plain(v[i]));
        path.pop();
      }
      copy = list;
    } else {
      const object = Object.create(null) as Record<string, unknown>;
      for (const [key, item] of Object.entries(v)) {
        if (key === '__proto__') continue;
        path.push(key);
        object[key] = plain(item);
        path.pop();
      }
      copy = object;
    }
    ancestors.delete(v);
    return copy;
  };
  const text = JSON.stringify(plain(value));
  return fromJson(ctx, text, places.length > 0 ? JSON.stringify(places) : '[]', longTexts, intrinsics);
}

function fromJson(ctx: QuickJSContext, text: string, places: string, longTexts: readonly string[], intrinsics: QuickJsIntrinsics): QuickJSHandle {
  const handles: QuickJSHandle[] = [];
  try {
    for (const one of [text, places, ...longTexts]) handles.push(assertQuickJsAllocated(ctx, ctx.newString(one)));
    const res = ctx.callFunction(intrinsics.fromJson, ctx.undefined, ...handles);
    if (!res.error) return res.value;
    res.error.dispose();
    throw new NotPassedOnError('The value could not be passed to the script (out of memory or stopped)');
  } finally {
    for (const handle of handles) handle.dispose();
  }
}

export interface QuickJsReadOptions {
  readonly intrinsics?: QuickJsIntrinsics | undefined;
  /** Throws when the script has to stop. */
  readonly checkRunning?: (() => void) | undefined;
  readonly maxStringChars?: number | undefined;
  readonly maxTotalChars?: number | undefined;
  readonly maxValues?: number | undefined;
  /** How many values an object or a list counts as, without what is in it. */
  readonly valuesPerObject?: number | undefined;
  /** Told what is not in the copy: it is too large, nested too deep, or nothing that can be copied. */
  readonly onMissing?: ((what: string, why?: 'size' | 'depth') => void) | undefined;
  /** Told the name of an entry that is not in the copy because of this name, see `FORBIDDEN_DUMP_KEYS`. */
  readonly onLeftOut?: ((name: string) => void) | undefined;
  /** For the log: a text that is too long comes with its beginning and a `…`, and this is told how many characters shorter that is. */
  readonly onShortened?: ((shorterBy: number) => void) | undefined;
  /** Told about how much memory the copy takes, in characters. */
  readonly onRead?: ((size: number) => void) | undefined;
}

/** Length of a text or list, or -1. */
function readQuickJsLength(ctx: QuickJSContext, handle: QuickJSHandle): number {
  const length = ctx.getProp(handle, 'length');
  try {
    return ctx.typeof(length) === 'number' ? ctx.getNumber(length) : -1;
  } finally {
    length.dispose();
  }
}

const count = (n: number): string => n.toLocaleString('en-US');

/** Copies a value out of the script. A BigInt is a number with all its digits, see `LongNumber`. */
export function readQuickJsValue(ctx: QuickJSContext, handle: QuickJSHandle, options: QuickJsReadOptions = {}): unknown {
  const { intrinsics, checkRunning, valuesPerObject = 1 } = options;
  const maxStringChars = options.maxStringChars ?? DEFAULT_MAX_STRING_CHARS;
  const maxTotalChars = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const maxValues = options.maxValues ?? DEFAULT_MAX_VALUES;
  let charsLeft = maxTotalChars;
  let valuesLeft = maxValues;
  const ancestors: QuickJSHandle[] = [];
  const missing = (what: string, why?: 'size' | 'depth'): void => options.onMissing?.(what, why);
  const tooMany = (): void => missing(`more than ${count(maxValues)} values`, 'size');

  /** Cut in the sandbox, so that the whole text is never copied. */
  const readBeginning = (text: QuickJSHandle): string | undefined => {
    if (!intrinsics) return undefined;
    const chars = ctx.newNumber(BEGINNING_CHARS);
    const begun = ctx.callFunction(intrinsics.begin, ctx.undefined, text, chars);
    chars.dispose();
    if (begun.error) {
      begun.error.dispose();
      return undefined;
    }
    try {
      return firstChars(readText(begun.value), BEGINNING_CHARS - 1);
    } finally {
      begun.value.dispose();
    }
  };

  const readText = (text: QuickJSHandle): string => {
    const length = readQuickJsLength(ctx, text);
    if (length > maxStringChars) {
      const begun = options.onShortened && readBeginning(text);
      if (begun !== undefined) {
        options.onShortened?.(length - begun.length - 1);
        return `${begun}…`;
      }
      missing(`a text of ${count(length)} characters (at most ${count(maxStringChars)} fit)`, 'size');
      return `[StringTooLarge:${length}]`;
    }
    if (length > charsLeft) {
      charsLeft = 0;
      missing(`more than ${count(maxTotalChars)} characters`, 'size');
      return '[MaxBytes]';
    }
    let raw = length < 0 ? undefined : ctx.getString(text);
    // The direct way ends at the first NUL and has other signs for half characters. JSON has both.
    if (raw !== undefined && (raw.length !== length || raw.includes('\ufffd')) && intrinsics) {
      const json = ctx.callFunction(intrinsics.toJson, ctx.undefined, text);
      if (json.error) {
        json.error.dispose();
        raw = undefined;
      } else {
        try {
          raw = JSON.parse(ctx.getString(json.value)) as string;
        } catch {
          raw = undefined;
        } finally {
          json.value.dispose();
        }
      }
    }
    if (raw === undefined) {
      missing('a text that could not be read', 'size');
      return '[UnserializableString]';
    }
    charsLeft -= raw.length;
    return raw;
  };

  const readList = (list: QuickJSHandle, length: number): unknown => {
    const out: unknown[] = [];
    for (let i = 0; i < length; i += 1) {
      checkRunning?.();
      if (valuesLeft <= 0) {
        tooMany();
        out.push(`[${count(length - i)} more]`);
        break;
      }
      const item = ctx.getProp(list, i);
      try {
        out.push(read(item));
      } finally {
        item.dispose();
      }
    }
    return out;
  };

  const readObject = (current: QuickJSHandle): unknown => {
    const out: Record<string, unknown> = {};
    let found = 0;
    const look = intrinsics?.look.alive ? ctx.callFunction(intrinsics.look, ctx.undefined, current) : undefined;
    if (look?.error) {
      look.error.dispose();
      checkRunning?.();
    } else if (look) {
      const names = look.value;
      try {
        if (ctx.typeof(names) === 'number') return readList(current, ctx.getNumber(names));
        const length = readQuickJsLength(ctx, names);
        for (let i = 0; i < length; i += 1) {
          checkRunning?.();
          if (valuesLeft <= 0) {
            tooMany();
            break;
          }
          if (charsLeft <= 0) break;
          const name = ctx.getProp(names, i);
          try {
            const key = readText(name);
            if (key.startsWith('[StringTooLarge:') || key === '[MaxBytes]' || key === '[UnserializableString]') continue;
            if (FORBIDDEN_DUMP_KEYS.has(key)) {
              options.onLeftOut?.(key);
              continue;
            }
            found += 1;
            const item = ctx.getProp(current, name);
            try {
              out[key] = read(item);
            } finally {
              item.dispose();
            }
          } finally {
            name.dispose();
          }
        }
      } finally {
        names.dispose();
      }
    }
    if (found > 0) return out;
    checkRunning?.();
    const date = readDate(current);
    if (date !== undefined) return date;
    // Something like an error can keep its name and message to itself, and a Map or Set does so with all it has.
    const [message, name, size] = ['message', 'name', 'size'].map((key) => ctx.getProp(current, key)) as [QuickJSHandle, QuickJSHandle, QuickJSHandle];
    try {
      if (ctx.typeof(name) === 'string') out['name'] = readText(name);
      if (ctx.typeof(message) === 'string') out['message'] = readText(message);
      if (ctx.typeof(size) === 'number' && ctx.getNumber(size) > 0) missing('a Map or Set (make a list or an object of it first)');
    } finally {
      message.dispose();
      name.dispose();
      size.dispose();
    }
    return out;
  };

  const read = (handleIn: QuickJSHandle): unknown => {
    checkRunning?.();
    if (!handleIn.alive) return undefined;
    valuesLeft -= 1;
    let current = handleIn;
    let owned = false;
    try {
      let kind = ctx.typeof(current);
      for (let depth = 0; kind === 'object' && depth < MAX_PROMISE_DEPTH; depth += 1) {
        checkRunning?.();
        const state = ctx.getPromiseState(current);
        if ('notAPromise' in state && state.notAPromise) break;
        if (state.type === 'pending') {
          missing('a promise that is not finished (it needs an `await`)');
          return '[Promise <pending>]';
        }
        if (state.type === 'rejected') missing('a promise that failed');
        if (owned && current.alive) current.dispose();
        current = state.type === 'fulfilled' ? state.value : state.error;
        owned = true;
        kind = ctx.typeof(current);
      }

      if (kind === 'boolean') return ctx.sameValue(current, ctx.true);
      if (kind === 'number') return ctx.getNumber(current);
      if (kind === 'string') return readText(current);
      if (kind === 'bigint') return fromScriptValue(ctx.getBigInt(current));
      if (kind !== 'object') return undefined;
      if (ctx.sameValue(current, ctx.null)) return null;
      if (ancestors.length >= MAX_DEPTH) {
        missing(`values nested more than ${MAX_DEPTH} levels deep`, 'depth');
        return '[MaxDepth]';
      }
      for (const ancestor of ancestors) {
        if (ctx.sameValue(ancestor, current)) {
          missing('a value that contains itself');
          return '[Circular]';
        }
      }
      ancestors.push(current);
      valuesLeft -= valuesPerObject - 1;
      try {
        return readObject(current);
      } finally {
        ancestors.pop();
      }
    } finally {
      if (owned && current.alive) current.dispose();
    }
  };

  /** A date as its text, like JSON has it. */
  const readDate = (current: QuickJSHandle): string | undefined => {
    const toIso = ctx.getProp(current, 'toISOString');
    try {
      if (ctx.typeof(toIso) !== 'function') return undefined;
      const res = ctx.callFunction(toIso, current);
      if (res.error) {
        res.error.dispose();
        return undefined;
      }
      try {
        return ctx.typeof(res.value) === 'string' ? readText(res.value) : undefined;
      } finally {
        res.value.dispose();
      }
    } finally {
      toIso.dispose();
    }
  };

  const value = read(handle);
  options.onRead?.(maxTotalChars - charsLeft + (maxValues - valuesLeft) * 16);
  return value;
}
