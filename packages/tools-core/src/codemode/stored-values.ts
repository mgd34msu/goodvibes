/** What the scripts of a chat keep with `store()`. */
import { isLongNumber, numberForJson, parseJsonExactly } from '@goodvibes/redaction';
import type { ChatMemory, ItemToKeep } from '../chat-memory.ts';
import { FORBIDDEN_DUMP_KEYS } from '../quickjs-values.ts';
import { CODEMODE_MAX_STORE_KEYS, CODEMODE_MAX_STORE_TOTAL_BYTES } from './sandbox-worker.ts';

/** Begins a text that stands for what JSON doesn't have. A text that begins with it anyway gets it twice. */
const MARK = '\u0001';
const ODD = [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY] as const;

function marked(value: unknown): unknown {
  if (typeof value === 'string') return value.startsWith(MARK) ? `${MARK}${value}` : value;
  if (typeof value === 'number' && Number.isFinite(value)) return numberForJson(value);
  if (value !== undefined && typeof value !== 'number') return value;
  return `${MARK}${ODD.findIndex((one) => Object.is(one, value))}`;
}

function unmarked(value: unknown): unknown {
  if (typeof value === 'string') {
    if (!value.startsWith(MARK)) return value;
    return value.startsWith(MARK, 1) ? value.slice(1) : ODD[Number(value.slice(1))];
  }
  if (typeof value !== 'object' || value === null || isLongNumber(value)) return value;
  const holder = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(holder)) holder[key] = unmarked(item);
  return holder;
}

const asText = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => marked(item));

function fromText(text: string): unknown {
  const value = parseJsonExactly(text);
  return text.includes('\\u0001') ? unmarked(value) : value;
}

export class StoredValues {
  constructor(private readonly memory: ChatMemory) {}

  of(sessionId: string): Record<string, unknown> {
    const values = Object.create(null) as Record<string, unknown>;
    for (const { name, value } of this.memory.list(sessionId, 'store')) values[JSON.parse(name) as string] = fromText(value);
    return values;
  }

  /** Gives the keys that there was no room for: another script of the chat may have stored something in the meantime. */
  add(sessionId: string, updates: Readonly<Record<string, unknown>>): string[] {
    const added = Object.entries(updates).filter(([key]) => !FORBIDDEN_DUMP_KEYS.has(key));
    if (added.length === 0) return [];
    // As JSON, a key is also right that has half a character in it.
    const sizes = new Map(this.memory.list(sessionId, 'store').map(({ name, value }) => [name, Buffer.byteLength(value)]));
    let total = 0;
    for (const size of sizes.values()) total += size;
    const items: ItemToKeep[] = [];
    const withoutRoom: string[] = [];
    for (const [key, given] of added) {
      const [name, value] = [JSON.stringify(key), asText(given)];
      const before = sizes.get(name);
      const size = Buffer.byteLength(value);
      if ((before === undefined && sizes.size >= CODEMODE_MAX_STORE_KEYS) || total - (before ?? 0) + size > CODEMODE_MAX_STORE_TOTAL_BYTES) {
        withoutRoom.push(key);
        continue;
      }
      sizes.set(name, size);
      total += size - (before ?? 0);
      items.push({ name, value });
    }
    if (items.length > 0) this.memory.keep(sessionId, 'store', items);
    return withoutRoom;
  }
}
