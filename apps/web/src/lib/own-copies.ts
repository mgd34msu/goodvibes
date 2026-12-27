/**
 * What is written and not sent yet, as the browser keeps it: once for all windows, where the newest text stands, and once
 * for the window it was written in. A window opens with its own again, and takes away from the shared copy only what it
 * holds itself. So two windows on one chat or one form don't lose each other's words.
 */
import {
  alsoForgotten,
  safeGetLocalStorage,
  safeGetSessionStorage,
  safeRemoveLocalStorage,
  safeRemoveSessionStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
  storedIn,
} from './safe-browser.ts';

const OWN = 'own:';
/** Before the id of a session: the service that has it. */
export const SERVICE_PREFIX = 'gv_draft_for:';
const OF_SESSION = /^gv_(?:draft|sent|edited):/;
/** What is put back into the shared copy when another window drops its own there. What belongs to no chat yet goes on in the window that has it. */
const SHARED_AGAIN = /^gv_(?:draft:(?!new:)|sent:|edited:|form:|unsent_mail:)/;
const HAS_FIELDS = /^gv_(?:edited|form):/;

export type Fields = Readonly<Record<string, unknown>>;

/** What was written in this window. */
export const ownCopy = (key: string): string | null => safeGetSessionStorage(OWN + key);

export function setOwnCopy(key: string, text: string): void {
  if (text === '' || !safeSetSessionStorage(OWN + key, text)) safeRemoveSessionStorage(OWN + key);
}

export const keptText = (key: string): string | null => ownCopy(key) ?? safeGetLocalStorage(key);

/** What another window had written in the shared copy before this one wrote there. That window can be closed by now. */
const ASIDE = 'gv_aside:';
interface Aside {
  readonly text: unknown;
  /** The field it stood in, for what has several. */
  readonly field?: string | undefined;
  /** The service whose session it was written in. */
  readonly service?: string | undefined;
}

function asideOf(key: string): readonly Aside[] {
  try {
    const aside: unknown = JSON.parse(safeGetLocalStorage(ASIDE + key) ?? '[]');
    return Array.isArray(aside) ? (aside as readonly Aside[]) : [];
  } catch {
    return [];
  }
}

function setAside(key: string, aside: readonly Aside[]): void {
  if (aside.length === 0 || !safeSetLocalStorage(ASIDE + key, JSON.stringify(aside))) safeRemoveLocalStorage(ASIDE + key);
}

const serviceNote = (key: string): string | undefined => (OF_SESSION.test(key) ? key.replace(OF_SESSION, SERVICE_PREFIX) : undefined);
const isEmpty = (value: unknown): boolean => value === undefined || value === '';
const isSame = (some: unknown, other: unknown): boolean => some === other || (isEmpty(some) && isEmpty(other)) || JSON.stringify(some) === JSON.stringify(other);

/** Takes the newest of what was put aside for a place that is free now. */
function takeAside(key: string, aside: readonly Aside[], field?: string): { readonly text: unknown; readonly others: readonly Aside[] } {
  const back = aside.findLast((one) => one.field === field);
  const note = serviceNote(key);
  if (back?.service !== undefined && note !== undefined) safeSetLocalStorage(note, back.service);
  return { text: back?.text, others: aside.filter((one) => one !== back) };
}

/**
 * What stands in the shared copy once this window has written `now` in the place of its `was`. What another window has
 * written there since is put aside, and comes back when the place is free again.
 */
function sharedAfter(key: string, shared: unknown, now: unknown, was: unknown, field?: string): unknown {
  const before = asideOf(key);
  let aside: readonly Aside[] = before.filter((one) => one.field !== field || !(isSame(one.text, was) || isSame(one.text, now) || isSame(one.text, shared)));
  let text = now;
  if (!isEmpty(now)) {
    const isOfAnother = !isEmpty(shared) && !isSame(shared, was) && !isSame(shared, now);
    const note = serviceNote(key);
    // Nobody has typed anything yet into a message that is only open to be changed
    if (isOfAnother && !(shared as { readonly isUntouched?: boolean }).isUntouched) {
      aside = [...aside, { text: shared, field, service: (note && safeGetLocalStorage(note)) ?? undefined }];
    }
  } else if (isSame(shared, was)) ({ text, others: aside } = takeAside(key, aside, field));
  else text = shared;
  if (!isSame(aside, before)) setAside(key, aside);
  return text;
}

/** @param was what this window held there until now */
export function keepText(key: string, now: string, was: string): void {
  setOwnCopy(key, now);
  const text = sharedAfter(key, safeGetLocalStorage(key) ?? '', now, was);
  if (typeof text === 'string' && text !== '' && safeSetLocalStorage(key, text)) return;
  // Nothing is left of what was kept before when it can't be written
  if (now === '' || safeGetLocalStorage(key) === was) safeRemoveLocalStorage(key);
}

export function fieldsOf(stored: string | null): Fields {
  try {
    const fields: unknown = JSON.parse(stored ?? '{}');
    return fields !== null && typeof fields === 'object' ? (fields as Fields) : {};
  } catch {
    return {};
  }
}

const textOf = (fields: Fields): string => (Object.values(fields).every(isEmpty) ? '' : JSON.stringify(fields));

/** As `keepText`, for several fields under one key. Those that this window doesn't change stay as another has written them. */
export function keepFields(key: string, now: Fields, was: Fields): void {
  setOwnCopy(key, textOf(now));
  const shared: Record<string, unknown> = { ...fieldsOf(safeGetLocalStorage(key)) };
  for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (now[name] === was[name]) continue;
    const text = sharedAfter(key, shared[name], now[name], was[name], name);
    if (isEmpty(text)) delete shared[name];
    else shared[name] = text;
  }
  const text = textOf(shared);
  if (text === '' || !safeSetLocalStorage(key, text)) safeRemoveLocalStorage(key);
}

export function forgetText(key: string): void {
  safeRemoveSessionStorage(OWN + key);
  safeRemoveLocalStorage(key);
}

/** Forgets what windows have put aside under `key`, of the services that `isIts` names. */
export function forgetAside(key: string, isIts: (service: string | undefined) => boolean): void {
  setAside(key, asideOf(key).filter(({ service }) => !isIts(service)));
}

function ownNames(): readonly string[] {
  try {
    return Object.keys(window.sessionStorage).filter((key) => key.startsWith(OWN)).map((key) => key.slice(OWN.length));
  } catch {
    // No storage, so nothing is kept in it.
    return [];
  }
}

/** What the names that begin with `prefix` go on with, in both copies. */
export const keptIn = (prefix: string): readonly string[] =>
  [...new Set([...storedIn(prefix), ...ownNames().filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))])];

const forgetOwn = (isForgotten: (key: string) => boolean): void => { for (const key of ownNames()) if (isForgotten(key)) setOwnCopy(key, ''); };
alsoForgotten(forgetOwn);
alsoForgotten((isForgotten) => { for (const key of storedIn(ASIDE)) if (isForgotten(key)) setAside(key, []); });

/** Holds something else each time after somebody has signed out, or a computer has removed this device. */
const FORGOTTEN = 'gv_forgotten';
const noteHeard = (): void => setOwnCopy(FORGOTTEN, safeGetLocalStorage(FORGOTTEN) ?? '');

/** To be called when something is forgotten. A window that is closed by now, and is opened again later, doesn't bring back its copies. */
export function voidClosedWindows(): void {
  safeSetLocalStorage(FORGOTTEN, String(Date.now()));
  noteHeard();
}

function checkOwn(): void {
  if ((ownCopy(FORGOTTEN) ?? '') !== (safeGetLocalStorage(FORGOTTEN) ?? '')) forgetOwn(() => true);
  noteHeard();
}
checkOwn();

interface Told {
  readonly key: string;
  readonly done: unknown;
}
const channel = typeof window === 'undefined' || typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('goodvibes-written');

/** Tells the other windows what is done with under `key`, as it was sent or discarded in this one. */
export function tellWindows(key: string, done?: unknown): void {
  channel?.postMessage({ key, done } satisfies Told);
}

/** @returns what ends it */
export function hearWindows(prefix: string, hear: (key: string, done: unknown) => void): () => void {
  const onMessage = ({ data }: MessageEvent<Told>): void => {
    if (data.key.startsWith(prefix)) hear(data.key, data.done);
  };
  channel?.addEventListener('message', onMessage);
  return () => channel?.removeEventListener('message', onMessage);
}

/** Puts what this window holds under `key` into the shared copy, where nothing stands now, with the service it is for. */
export function shareAgain(key: string): void {
  const own = SHARED_AGAIN.test(key) ? ownCopy(key) : null;
  if (own === null) return;
  safeSetLocalStorage(key, own);
  const note = key.replace(OF_SESSION, SERVICE_PREFIX);
  const service = ownCopy(note);
  if (note !== key && service !== null) safeSetLocalStorage(note, service);
}

if (channel) {
  window.addEventListener('storage', ({ key, newValue }) => {
    if (key === FORGOTTEN) return noteHeard();
    if (key === null) return;
    if (newValue === null) return shareAgain(key);
    const own = fieldsOf(HAS_FIELDS.test(key) ? ownCopy(key) : null);
    const shared = fieldsOf(newValue);
    if (Object.keys(own).some((name) => !(name in shared))) safeSetLocalStorage(key, textOf({ ...own, ...shared }));
  });
}

/** The copies of this window, for the one that takes its place when the desktop app is started again. */
export const ownCopies = (): string => JSON.stringify(Object.fromEntries(ownNames().map((key) => [key, ownCopy(key)])));

export function takeOwnCopies(copies: string): void {
  for (const [key, text] of Object.entries(fieldsOf(copies))) if (typeof text === 'string') setOwnCopy(key, text);
  checkOwn();
}
