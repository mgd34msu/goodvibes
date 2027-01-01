/**
 * Something that can be changed on two machines while they don't hear of each other, such as an entry of a list. Once they
 * do, each part of it is as it was changed last, wherever that was, and nothing is lost because another part was changed
 * elsewhere.
 */
import { z } from 'zod';

/** When something was changed, and on which machine. */
const ChangedAtSchema = z.tuple([z.number().int(), z.string().min(1)]);
type ChangedAt = z.infer<typeof ChangedAtSchema>;
/** By the name of each part that was changed since. All others are as old as `ALL` says. */
export const PartTimesSchema = z.record(z.string(), ChangedAtSchema);
export type PartTimes = z.infer<typeof PartTimesSchema>;
const ALL = '';

/** Without a rule, each field is a part. */
export interface PartRules {
  /** Fields that hold parts of their own, or a list of things with an `id`, each of which is one. They are always there. */
  readonly open?: Readonly<Record<string, PartRules | 'byId'>>;
  /** Fields that only make sense with each other, such as a state and what it waits for. */
  readonly together?: readonly (readonly string[])[];
}

/** One state of it. Each has another `rev` and `origin`, and the later one of two knows of the other. */
export interface InParts {
  readonly rev: number;
  readonly origin: string;
  /** Undefined when it was deleted. */
  readonly value: unknown;
  /** Missing when all of it is as old as this state. */
  readonly parts?: PartTimes | undefined;
}

type Parts = Map<string, unknown>;

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null && !Array.isArray(value);
const isSame = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isAfter = ([at, origin]: ChangedAt, [otherAt, otherOrigin]: ChangedAt): boolean => at > otherAt || (at === otherAt && origin > otherOrigin);
const later = (a: ChangedAt, b: ChangedAt): ChangedAt => (isAfter(b, a) ? b : a);
const stateOf = ({ rev, origin }: InParts): ChangedAt => [rev, origin];
const timesOf = (state: InParts): PartTimes => state.parts ?? { [ALL]: stateOf(state) };
const timeOf = (times: PartTimes, name: string): ChangedAt => times[name] ?? times[ALL]!;

function apart(value: object, rules: PartRules, prefix = '', parts: Parts = new Map()): Parts {
  const fields = new Map(Object.entries(value).filter(([, field]) => field !== undefined));
  for (const names of rules.together ?? []) {
    const there = names.filter((name) => fields.has(name));
    if (there.length > 0) parts.set(prefix + names.join('+'), Object.fromEntries(there.map((name) => [name, fields.get(name)])));
    for (const name of there) fields.delete(name);
  }
  for (const [name, field] of fields) {
    const inner = rules.open?.[name];
    if (inner === 'byId' && Array.isArray(field)) {
      for (const one of field as readonly { readonly id: string }[]) parts.set(`${prefix}${name}/${one.id}`, one);
    } else if (typeof inner === 'object' && isObject(field)) {
      apart(field, inner, `${prefix}${name}/`, parts);
    } else {
      parts.set(prefix + name, field);
    }
  }
  return parts;
}

/** In the same order on every machine. */
function putTogether(parts: Parts, rules: PartRules, prefix = ''): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  const open = Object.entries(rules.open ?? {});
  for (const [path, part] of [...parts].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const name = path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
    if (name === undefined || open.some(([field]) => name.startsWith(`${field}/`))) continue;
    if (rules.together?.some((names) => names.join('+') === name)) Object.assign(value, part);
    else value[name] = part;
  }
  for (const [name, inner] of open) {
    const within = `${prefix}${name}/`;
    if (name in value) continue;
    value[name] = inner === 'byId'
      ? [...parts].filter(([path]) => path.startsWith(within)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, one]) => one)
      : putTogether(parts, inner, within);
  }
  return value;
}

/**
 * How it is after a change on this machine; undefined when nothing is different. `was` is what this machine had until then,
 * when `before` already holds more than that.
 */
export function changedHere(
  before: InParts | undefined,
  value: object,
  { at, origin, rules, was }: { readonly at: number; readonly origin: string; readonly rules: PartRules; readonly was?: unknown },
): InParts | undefined {
  const rev = Math.max(at, (before?.rev ?? -1) + 1);
  const now: ChangedAt = [rev, origin];
  if (!before || !isObject(before.value)) return { rev, origin, value, parts: { [ALL]: now } };
  const parts = apart(before.value, rules);
  const known = isObject(was) ? apart(was, rules) : parts;
  const here = apart(value, rules);
  const changed = [...new Set([...known.keys(), ...here.keys()])].filter((name) => !isSame(known.get(name), here.get(name)));
  if (changed.length === 0) return undefined;
  for (const name of changed) {
    if (here.has(name)) parts.set(name, here.get(name));
    else parts.delete(name);
  }
  return { rev, origin, value: putTogether(parts, rules), parts: { ...timesOf(before), ...Object.fromEntries(changed.map((name) => [name, now])) } };
}

/** What both together are. `isNewsHere`: the other one has something later than this one, `isNewsThere` the other way round. */
function both(here: InParts, there: InParts, rules: PartRules): Pick<InParts, 'value' | 'parts'> & { readonly isNewsHere: boolean; readonly isNewsThere: boolean } {
  const [ours, theirs] = [timesOf(here), timesOf(there)];
  if (!isObject(here.value) || !isObject(there.value)) {
    // Deleted on one of them. What was changed after that is there again.
    const [last, lastThere] = [ours, theirs].map((times) => Object.values(times).reduce(later)) as [ChangedAt, ChangedAt];
    const isNewsHere = isAfter(lastThere, last);
    return { ...(isNewsHere ? { value: there.value, parts: theirs } : { value: here.value, parts: ours }), isNewsHere, isNewsThere: isAfter(last, lastThere) };
  }
  const [parts, partsThere] = [apart(here.value, rules), apart(there.value, rules)];
  const all = later(ours[ALL]!, theirs[ALL]!);
  const times: Record<string, ChangedAt> = { [ALL]: all };
  let isNewsHere = isAfter(theirs[ALL]!, ours[ALL]!);
  let isNewsThere = isAfter(ours[ALL]!, theirs[ALL]!);
  for (const name of new Set([...parts.keys(), ...partsThere.keys(), ...Object.keys(ours), ...Object.keys(theirs)])) {
    if (name === ALL) continue;
    const [at, atThere] = [timeOf(ours, name), timeOf(theirs, name)];
    if (isAfter(atThere, at)) {
      isNewsHere = true;
      if (partsThere.has(name)) parts.set(name, partsThere.get(name));
      else parts.delete(name);
    } else if (isAfter(at, atThere)) {
      isNewsThere = true;
    }
    const last = later(at, atThere);
    if (!isSame(last, all)) times[name] = last;
  }
  return { value: putTogether(parts, rules), parts: times, isNewsHere, isNewsThere };
}

/** The same with times that are right, once `moveOf` says by how much one was wrong that this machine noted; undefined when all were right. */
export function movedInTime(state: InParts, moveOf: (origin: string, at: number) => number): InParts | undefined {
  const moved = ([at, origin]: ChangedAt): ChangedAt => [at + moveOf(origin, at), origin];
  const parts = state.parts && Object.fromEntries(Object.entries(state.parts).map(([name, time]) => [name, moved(time)]));
  // It is never older than one of its parts.
  const rev = Math.max(moved(stateOf(state))[0], ...Object.values(parts ?? {}).map(([at]) => at));
  return rev === state.rev && isSame(parts, state.parts) ? undefined : { ...state, rev, ...(parts ? { parts } : {}) };
}

/** How it is once this machine has heard of another state of it; undefined when that brings nothing. */
export function joinedWith(here: InParts, there: InParts, origin: string, rules: PartRules): InParts | undefined {
  const { isNewsHere, isNewsThere, value, parts } = both(here, there, rules);
  const isLaterState = isAfter(stateOf(there), stateOf(here));
  if (!isNewsHere && !isLaterState) return undefined;
  // The other one knows all of it.
  if (!isNewsThere && isLaterState) return there;
  return { rev: Math.max(here.rev, there.rev) + 1, origin, value, parts };
}
