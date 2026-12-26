/**
 * A message as text, with its long texts behind its JSON just as they are. JSON of many megabytes takes so long to make
 * and to read that everything else in the service would wait for it.
 */

const LONG_TEXT_CHARS = 100_000;

type Key = string | number;

interface Found {
  readonly path: readonly Key[];
  readonly text: string;
}

interface Packed {
  /** The message, with nothing where its long texts belong. */
  readonly value: unknown;
  /** Where they belong, in the order in which they follow. */
  readonly texts: ReadonlyArray<{ readonly path: readonly Key[]; readonly length: number }>;
}

/** Adds the long texts in `value` to `found`; `path` is where it is. */
function findLongTexts(value: unknown, path: Key[], found: Found[]): void {
  if (typeof value === 'string') {
    // Half of an emoji only comes back from the database when it is in the JSON, which writes it out.
    if (value.length > LONG_TEXT_CHARS && value.isWellFormed()) found.push({ path: [...path], text: value });
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Array.isArray(value) ? value.entries() : Object.entries(value)) {
    path.push(key);
    findLongTexts(item, path, found);
    path.pop();
  }
}

function withoutText(value: unknown, [key, ...below]: readonly Key[]): unknown {
  if (key === undefined) return '';
  if (Array.isArray(value)) return value.with(Number(key), withoutText(value[Number(key)], below));
  const object = value as Record<Key, unknown>;
  return { ...object, [key]: withoutText(object[key], below) };
}

export function pack(value: unknown): string {
  const found: Found[] = [];
  findLongTexts(value, [], found);
  if (found.length === 0) return JSON.stringify(value);
  const packed: Packed = {
    value: found.reduce((rest, { path }) => withoutText(rest, path), value),
    texts: found.map(({ path, text }) => ({ path, length: text.length })),
  };
  // JSON has no line break of its own, so the first one is the end of it.
  return `${JSON.stringify(packed)}\n${found.map(({ text }) => text).join('')}`;
}

export function unpack(packed: string): unknown {
  const end = packed.indexOf('\n');
  if (end < 0) return JSON.parse(packed);
  const { value, texts } = JSON.parse(packed.slice(0, end)) as Packed;
  const whole: Record<Key, unknown> = { value };
  let at = end + 1;
  for (const { path, length } of texts) {
    let place = whole;
    let key: Key = 'value';
    for (const next of path) {
      place = place[key] as Record<Key, unknown>;
      key = next;
      if (!place || typeof place !== 'object' || !Object.hasOwn(place, key)) throw new Error('A message has a long text without a place for it');
    }
    place[key] = packed.slice(at, at + length);
    at += length;
  }
  if (at !== packed.length) throw new Error('A message has more or less text than it says');
  return whole['value'];
}
