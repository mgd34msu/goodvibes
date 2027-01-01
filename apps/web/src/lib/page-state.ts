/**
 * What is open on the page, so that it opens at the same place when it is loaded again for a new version of GoodVibes.
 * How that is kept, and what was typed, is in `page-state-restore.ts`, which isn't needed before.
 */
import { useInsertionEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { LARGE, sharedText, shareText, untilTextsAreKept } from './large-text-storage.ts';
import { NOTICES_ID } from './modal-stack-state.ts';
import { ownCopies, takeOwnCopies } from './draft-copies.ts';
import { safeGetSessionStorage, safeRemoveSessionStorage, safeSetSessionStorage, storedIn } from './safe-browser.ts';

declare global {
  interface Window {
    /** Which of the windows this is that the desktop app was started again with. The main one is the first and has no number. */
    goodvibesWindow?: number;
  }
}

const PLACE_KEY = 'gv_page_place';
/** What a window of the desktop app leaves to the one that takes its place when the app is started again. */
const leftFor = (nth: number | string): string => `${PLACE_KEY}:${nth}`;

/** Where it goes when it has no room in the storage of this window, which holds that name then. */
const ELSEWHERE = leftFor(crypto.getRandomValues(new Uint32Array(2)).join('-'));
function placeElsewhere(): string | undefined {
  const place = safeGetSessionStorage(PLACE_KEY);
  return place?.startsWith(LARGE) ? place.slice(LARGE.length) : undefined;
}

function readPlace(): string | null {
  const name = placeElsewhere();
  return name === undefined ? safeGetSessionStorage(PLACE_KEY) : sharedText(name);
}

/** @returns whether it is kept for the next page of this window, or will be. Nothing is left of it when `place` is empty. */
export function writePlace(place: string): boolean | Promise<boolean> {
  const name = placeElsewhere() ?? ELSEWHERE;
  const isHere = place !== '' && safeSetSessionStorage(PLACE_KEY, place);
  if (place !== '' && !isHere) {
    const isNoted = safeSetSessionStorage(PLACE_KEY, LARGE + name);
    const isKept = shareText(name, place);
    if (isNoted || isKept === false) return isKept;
  }
  void shareText(name, '');
  if (!isHere) safeRemoveSessionStorage(PLACE_KEY);
  return isHere || place === '';
}

const nth = globalThis.window?.goodvibesWindow ?? 0;
const left = sharedText(leftFor(nth));
if (left !== null) {
  void writePlace(left);
  void shareText(leftFor(nth), '');
}
const copies = sharedText(leftFor(`own:${nth}`));
if (copies !== null) {
  takeOwnCopies(copies);
  void shareText(leftFor(`own:${nth}`), '');
}

function read(): Readonly<Record<string, unknown>> | undefined {
  try {
    return JSON.parse(readPlace() ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}

/** What the page before this one held, when this one was loaded for a new version. */
export const pageBefore = read();
/** What was open there, until it is on this page and somebody does something. What was on a hidden tab waits for that tab. */
export const wasOpen = new Map(Object.entries(pageBefore?.['open'] ?? {}));
/** Asks for what is open now. */
export const isOpen = new Map<string, () => unknown>();

/**
 * Has `now` asked for what is open under `name` when the page is about to be loaded again, also on a tab that isn't shown.
 * Never a key or a password.
 */
export function useKeptPlace(name: string, now: () => unknown): void {
  const latest = useRef(now);
  latest.current = now;
  useInsertionEffect(() => {
    const ask = (): unknown => latest.current();
    isOpen.set(name, ask);
    return () => {
      if (isOpen.get(name) === ask) isOpen.delete(name);
    };
  }, [name]);
}

/** What was open under `name` on the page before this one. */
export const placeBefore = <T>(name: string): T | undefined => wasOpen.get(name) as T | undefined;

const CHAT_KEY = 'gv_page_chat';
/** The chat this window was at last. Of a page that a person loads again it is all that is kept of what was open. */
export const chatBefore = (): string | undefined => safeGetSessionStorage(CHAT_KEY) ?? undefined;
export function keepChat(id: string | undefined): void {
  if (id === undefined) safeRemoveSessionStorage(CHAT_KEY);
  else safeSetSessionStorage(CHAT_KEY, id);
}

/** As `useState` of React, for what is open on the page: the new page begins with it when this one is loaded again. */
export function usePlaceState<T>(name: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => placeBefore<T>(name) ?? (initial instanceof Function ? initial() : initial));
  useKeptPlace(name, () => value);
  return [value, setValue];
}

/** As `useRef` of React, for what is typed on a part of the page that isn't shown. `toKeep` leaves out keys and passwords. */
export function useTypedRef<T>(name: string, toKeep: (value: T | undefined) => T | undefined = (value) => value): RefObject<T | undefined> {
  const ref = useRef(placeBefore<T>(`typed.${name}`));
  useKeptPlace(`typed.${name}`, () => toKeep(ref.current));
  return ref;
}

interface Keeper {
  /** Gives back whether what is typed is kept, or will be. */
  readonly keep: () => boolean | Promise<boolean>;
  readonly forget: () => void;
}
let keeper: Keeper = { keep: () => true, forget: () => {} };
export const keepWith = (keeps: Keeper): void => { keeper = keeps; };
/**
 * To be called right before the page is loaded again.
 * @returns whether what is typed is kept for the next page. It is a promise while that is still being written.
 */
export function keepPage(): boolean | Promise<boolean> {
  const isKept = keeper.keep();
  return untilTextsAreKept()?.then(() => isKept) ?? isKept;
}
/** After signing out: nothing of the page before comes back any more. */
export function forgetPlace(): void {
  wasOpen.clear();
  keepChat(undefined);
  void writePlace('');
  for (const one of storedIn(leftFor(''))) void shareText(leftFor(one), '');
  keeper.forget();
}

const TYPED = 'typed.';
/** What was typed for a computer that the page isn't on now. The name of its connection comes after it. */
const LEFT = 'left ';

/**
 * The page goes on for another computer, or begins anew for the same one, as after it was paired with again. What was typed
 * for `before` is in its fields again once the page is back there, and never in those of another computer.
 * @param staysOpen what else was open comes back too
 */
export function goOnFor(before: string, next: string, staysOpen = false): void {
  const now = new Map([...wasOpen, ...[...isOpen].map(([name, ask]) => [name, ask()] as const)]);
  const left = new Map([...wasOpen].filter(([name]) => name.startsWith(LEFT)));
  left.set(LEFT + before, Object.fromEntries([...now].filter(([name]) => name.startsWith(TYPED))));
  if (!staysOpen) forgetPlace();
  for (const names of [wasOpen, isOpen]) for (const name of [...names.keys()]) if (name.startsWith(TYPED) || name.startsWith(LEFT)) names.delete(name);
  const back = Object.entries(left.get(LEFT + next) ?? {});
  left.delete(LEFT + next);
  for (const [name, value] of [...left, ...back]) wasOpen.set(name, value);
}

/** The page can't be drawn, perhaps because of what was open on it. The next one begins without that. */
export function forgetOpen(): void {
  keepChat(undefined);
  const kept = read();
  if (kept) void writePlace(JSON.stringify({ filled: kept['filled'], refused: kept['refused'] }));
}

export const holds = new Map<symbol, () => boolean>();

/** While `isBusy`, the page isn't loaded again by itself, also when it stands on a tab that isn't shown. */
export function useHoldPage(isBusy: () => boolean): void {
  const latest = useRef(isBusy);
  latest.current = isBusy;
  useInsertionEffect(() => {
    const hold = Symbol('hold');
    holds.set(hold, () => latest.current());
    return () => { holds.delete(hold); };
  }, []);
}

export type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
export const isField = (target: EventTarget | null): target is Field =>
  target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
export const stateOf = (field: Field): string =>
  (field instanceof HTMLInputElement && /^(?:checkbox|radio)$/.test(field.type) ? String(field.checked) : field.value);

export interface BeforeTyping {
  /** What the field held. */
  readonly held: string;
  /** The page it is on, and the tab of that page. What is typed there usually stays while another tab is shown. */
  readonly page: Element | null;
  readonly tab: Element | undefined;
  /** Whether what is typed there is kept without this, as `data-kept` says. */
  readonly isKept: boolean;
}
/** The fields somebody has been in. */
export const fieldsBefore = new Map<Field, BeforeTyping>();
export function noteField(field: Field, held: string): void {
  if (fieldsBefore.has(field)) return;
  const page = field.closest('.gv-dest-root');
  fieldsBefore.set(field, { held, page, tab: [...page?.children ?? []].find((tab) => tab.contains(field)), isKept: field.closest('[data-kept]') !== null });
}

/** When somebody last did something on this page. */
let actedAt = -Infinity;
export const lastActedAt = (): number => actedAt;

/** Notes what is typed and that something is done. To be called once, before anything is drawn. */
export function watchTyping(): void {
  // The desktop app ends and starts again. What belongs to one page ends with it, so it is left where the next app finds it.
  window.addEventListener('goodvibes:app-ends', (event) => {
    void keepPage();
    const nextNth = (event as CustomEvent<number>).detail;
    void shareText(leftFor(nextNth), readPlace() ?? '');
    void shareText(leftFor(`own:${nextNth}`), ownCopies());
    void writePlace('');
  });
  document.addEventListener('focusin', ({ target }) => {
    if (isField(target)) noteField(target, stateOf(target));
  }, true);
  document.addEventListener('input', ({ target }) => {
    if (isField(target)) noteField(target, '');
  }, true);
  const onDone = ({ isTrusted, target }: Event): void => {
    if (!isTrusted || (target instanceof Element && target.closest(`#${NOTICES_ID}`))) return;
    actedAt = performance.now();
    for (const name of wasOpen.keys()) if (isOpen.has(name)) wasOpen.delete(name);
  };
  for (const name of ['pointerdown', 'keydown', 'wheel']) document.addEventListener(name, onDone, { capture: true, passive: true });
}
