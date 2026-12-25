import type { z } from 'zod';
import { isLongNumber, type LongNumber } from '@goodvibes/redaction';

type Path = readonly (string | number)[];

function hasLongNumber(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return isLongNumber(value) || (Array.isArray(value) ? value : Object.values(value)).some(hasLongNumber);
}

function mapLongNumbers(value: unknown, path: Path, map: (item: LongNumber, path: Path) => unknown): unknown {
  if (isLongNumber(value)) return map(value, path);
  if (Array.isArray(value)) return value.map((item, at) => mapLongNumbers(item, [...path, at], map));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapLongNumbers(item, [...path, key], map)]));
}

function valueAt(value: unknown, path: Path): unknown {
  let at = value;
  for (const key of path) {
    if (typeof at !== 'object' || at === null) return undefined;
    at = Reflect.get(at, key) as unknown;
  }
  return at;
}

/** What the schema expects at each place it refused, the alternatives of a union included. */
function expectedAt(issues: readonly z.ZodIssue[], found = new Map<string, Set<string>>()): Map<string, Set<string>> {
  for (const issue of issues) {
    const key = JSON.stringify(issue.path);
    const expected = found.get(key) ?? new Set<string>();
    if (issue.code === 'invalid_type') expected.add(issue.expected);
    found.set(key, expected);
    if (issue.code === 'invalid_union') for (const error of issue.unionErrors) expectedAt(error.issues, found);
  }
  return found;
}

/**
 * Reads the arguments of a call with the tool's schema. Numbers with more digits than JavaScript's (`LongNumber`) go to the
 * tool with all of them where the schema takes any value, and as text where it wants text. Where it wants a JavaScript
 * number, they are rounded.
 */
export function parseToolInput<T>(schema: z.ZodType<T>, args: unknown): z.SafeParseReturnType<T, T> {
  let input = args;
  for (;;) {
    const parsed = schema.safeParse(input);
    if (!hasLongNumber(input)) return parsed;
    const refused = parsed.success ? new Map<string, Set<string>>() : expectedAt(parsed.error.issues);
    const isWrong = (item: LongNumber, path: Path): boolean => {
      if (!parsed.success) return refused.has(JSON.stringify(path));
      const taken = valueAt(parsed.data, path);
      return taken !== item && taken !== undefined;
    };
    // A schema can also refuse the object around the number.
    const isInWrong = (_item: LongNumber, path: Path): boolean => path.some((_key, at) => refused.has(JSON.stringify(path.slice(0, at))));
    let changed = false;
    for (const isMeant of [isWrong, isInWrong]) {
      if (changed) break;
      input = mapLongNumbers(input, [], (item, path) => {
        if (!isMeant(item, path)) return item;
        changed = true;
        return refused.get(JSON.stringify(path))?.has('string') ? item.rawJSON : Number(item.rawJSON);
      });
    }
    if (!changed) return parsed;
  }
}

/** `parseToolInput`, with arguments the schema refuses as an error. */
export function readToolInput<T>(schema: z.ZodType<T>, args: unknown): T {
  const parsed = parseToolInput(schema, args);
  if (!parsed.success) throw parsed.error;
  return parsed.data;
}
