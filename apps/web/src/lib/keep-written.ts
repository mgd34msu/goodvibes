/** Writes into both copies of `own-copies.ts` what is typed: into the one of this window and the shared one. */
import {
  asideOf, fieldsOf, isEmpty, isSame, serviceNote, setAside, setOwnCopy, textOf, type Aside, type Fields,
} from './own-copies.ts';
import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';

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
  setOwnCopy(key, '');
  safeRemoveLocalStorage(key);
}
