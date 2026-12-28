/**
 * A JavaScript number holds about 16 digits. Longer ones (ids, for example) would get other last digits, so they stay what
 * they are in the JSON text: a long number here, which `JSON.stringify` writes out digit by digit as it came. A long
 * number is an object that only JSON knows; `structuredClone`, `postMessage` and code that counts need `toScriptValue` or
 * `roundLongNumbers` first.
 */
export interface LongNumber {
  /** Its digits, as they were written. */
  readonly rawJSON: string;
}

const rawJson: unknown = Reflect.get(JSON, 'rawJSON');
const isRawJson: unknown = Reflect.get(JSON, 'isRawJSON');

/** Only a text with one of these can have a number that JavaScript doesn't hold. */
const MAY_BE_LONG = /[\d.]{16}|\d[eE][+-]?\d{3}/;
const INTEGER = /^-?\d+$/;

export function isLongNumber(value: unknown): value is LongNumber {
  return typeof value === 'object' && value !== null && typeof isRawJson === 'function' && isRawJson(value) === true;
}

/** The value of a decimal number in one way of writing: its digits without zeros at the ends, and the power of ten. */
function normalForm(text: string): string {
  const [, sign = '', whole = '', fraction = '', power = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text) ?? [];
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  const short = digits.replace(/0+$/, '');
  return short === '' ? '0' : `${sign}${short}e${Number(power) - fraction.length + digits.length - short.length}`;
}

function holds(value: number, source: string): boolean {
  if (INTEGER.test(source)) return Number.isSafeInteger(value);
  if (source.length < 16 && !/[eE]/.test(source)) return true;
  return Number.isFinite(value) && normalForm(String(value)) === normalForm(source);
}

/** `JSON.parse`, with every number exactly as it was written. */
export function parseJsonExactly(text: string): unknown {
  if (typeof rawJson !== 'function' || !MAY_BE_LONG.test(text)) return JSON.parse(text);
  return JSON.parse(text, (_key: string, value: unknown, context?: { readonly source?: string }): unknown => (
    typeof value === 'number' && context?.source !== undefined && !holds(value, context.source) ? rawJson(context.source) : value
  ));
}

const longFromBigInt = (value: bigint): unknown => (typeof rawJson === 'function' ? rawJson(value.toString()) : Number(value));

/** `JSON.stringify`, with a BigInt as the number it is. */
export function stringifyExactly(value: unknown, space?: number): string | undefined {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === 'bigint' ? longFromBigInt(item) : item), space);
}

/**
 * For `JSON.stringify`: `parseJsonExactly` gives the same JavaScript number again. A large one would come back as a long
 * number otherwise, whose last digits nobody has written.
 */
export function numberForJson(value: number): unknown {
  if (typeof rawJson !== 'function') return value;
  if (Object.is(value, -0)) return rawJson('-0');
  return Number.isInteger(value) && !Number.isSafeInteger(value) ? rawJson(value.toExponential()) : value;
}

const isLong = (value: unknown): value is LongNumber | bigint => typeof value === 'bigint' || isLongNumber(value);

/** An array or a plain object: what JSON can hold and what is searched for numbers. */
function isHolder(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return Array.isArray(value) || prototype === Object.prototype || prototype === null;
}

/** An object can be in the value more than once, or hold itself: `seen` has those that were looked at. */
function hasLong(value: unknown, seen: Set<object>): boolean {
  if (isLong(value)) return true;
  if (!isHolder(value) || seen.has(value)) return false;
  seen.add(value);
  for (const item of Array.isArray(value) ? value : Object.values(value)) if (hasLong(item, seen)) return true;
  return false;
}

function mapped(value: unknown, map: (item: LongNumber | bigint) => unknown, copies: Map<object, object>): unknown {
  if (isLong(value)) return map(value);
  if (!isHolder(value)) return value;
  const known = copies.get(value);
  if (known) return known;
  const copy: object = Array.isArray(value) ? new Array<unknown>(value.length) : Object.create(Object.getPrototypeOf(value) as object | null) as object;
  copies.set(value, copy);
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(copy, key, { value: mapped(item, map, copies), enumerable: true, writable: true, configurable: true });
  }
  return copy;
}

const mapNumbers = (value: unknown, map: (item: LongNumber | bigint) => unknown): unknown => (
  hasLong(value, new Set()) ? mapped(value, map, new Map()) : value);

/** For code that has only JavaScript's numbers: long ones are rounded. What has none comes back as it is. */
export const roundLongNumbers = (value: unknown): unknown => mapNumbers(value, (item) => Number(typeof item === 'bigint' ? item : item.rawJSON));

/** For a reader of whom it is not known what he does with a long number: each is the text of its digits. */
export const longNumbersAsText = (value: unknown): unknown => mapNumbers(value, (item) => (typeof item === 'bigint' ? item.toString() : item.rawJSON));

/** For a script: a long whole number becomes a BigInt, which has all its digits. Others have none, and are rounded. */
export const toScriptValue = (value: unknown): unknown => mapNumbers(value, (item) => {
  if (typeof item === 'bigint') return item;
  return INTEGER.test(item.rawJSON) ? BigInt(item.rawJSON) : Number(item.rawJSON);
});

/** What a script gives back: its BigInts become numbers with all their digits. */
export const fromScriptValue = (value: unknown): unknown => mapNumbers(value, (item) => {
  if (typeof item !== 'bigint') return item;
  const short = Number(item);
  return Number.isSafeInteger(short) ? short : longFromBigInt(item);
});

/** `structuredClone`, also of a value with long numbers. */
export function copyExactly<T>(value: T): T;
export function copyExactly(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return parseJsonExactly(JSON.stringify(value));
  }
}
