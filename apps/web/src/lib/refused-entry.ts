/**
 * What GoodVibes refuses is still in its form, unless something else was typed there meanwhile or the form is gone. Then it
 * is shown beside the page, so that nothing of it is lost. Keys and passwords are only named, to be typed again.
 */
import { useSyncExternalStore } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { alsoForget, hasSignedOutSince } from './kept-drafts.ts';
import { fieldsBefore, pageBefore, type Field } from './page-place.ts';
import { watchEntries } from './pressed-twice.ts';
import { errMsg } from './rpc-helpers.ts';
import { isStepUpCancelledError } from './step-up-rpc.ts';
import { isSecret, labelOf } from './typed-field.ts';

export interface RefusedEntry {
  readonly reason: string;
  readonly typed: readonly { readonly label: string; readonly text: string }[];
  /** The keys and passwords in it. */
  readonly again: readonly string[];
  /** The service that refused it, if that tells which it is. */
  readonly serviceId?: string | undefined;
}

const NOTHING: readonly RefusedEntry[] = [];
/** Also what was still shown when the page was loaded again for a new version. */
let shown = (pageBefore?.['refused'] as readonly RefusedEntry[] | undefined) ?? NOTHING;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function show(entries: readonly RefusedEntry[]): void {
  shown = entries;
  for (const listener of listeners) listener();
}

export const refusedEntries = (): readonly RefusedEntry[] => shown;
export const useRefusedEntries = (): readonly RefusedEntry[] => useSyncExternalStore(subscribe, refusedEntries, () => NOTHING);
export const dismissRefused = (entry: RefusedEntry): void => show(shown.filter((one) => one !== entry));

const isText = (field: Field): boolean =>
  field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && !/^(?:checkbox|radio|button|submit|reset|file|color|range|search)$/.test(field.type));
const SEARCHES = /^(?:search|filter|find)\b/i;
const formOf = (field: Field): Element | null => field.closest('form, [role="dialog"], .gv-card');

/** Several names in one field, with commas or on lines of their own, are sent one by one. */
const isIn = (sent: string, text: string): boolean =>
  text.split(/[,\n]/).every((part) => sent.includes(JSON.stringify(part.trim()).slice(1, -1)));

/** Notes what stands in the fields when a button is pressed. Those of a tab that isn't shown don't belong to it. */
watchEntries(() => {
  const pressedAt = performance.now();
  const entered = [...fieldsBefore].flatMap(([field, { isKept }]) => {
    if (isKept || !isText(field) || field.value.trim() === '' || field.getClientRects().length === 0) return [];
    const label = labelOf(field);
    return SEARCHES.test(label) ? [] : [{ label, text: field.value, form: formOf(field), isHidden: isSecret(field) }];
  });
  if (entered.length === 0) return undefined;
  return (client, params, err) => {
    const { serviceId, isRemoved } = (client as Partial<GoodVibesClient>).getState?.() ?? {};
    // Without a cause the person has called it off
    if (isRemoved || hasSignedOutSince(pressedAt) || (isStepUpCancelledError(err) && !(err instanceof Error && err.cause))) return;
    const sent = JSON.stringify(params) ?? '';
    const found = entered.filter(({ text }) => isIn(sent, text));
    // An amount or a time is sent in another form than it is typed in
    const refused = entered.filter((one) => found.includes(one) || (one.form !== null && found.some(({ form }) => form === one.form)));
    const here = new Set([...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].map(({ value }) => value));
    if (refused.every(({ text }) => here.has(text))) return;
    show([...shown, {
      reason: errMsg(err),
      typed: refused.flatMap(({ label, text, isHidden }) => (isHidden ? [] : [{ label, text }])),
      again: refused.flatMap(({ label, isHidden }) => (isHidden ? [label] : [])),
      serviceId,
    }]);
  };
});

alsoForget((sessionId, serviceId) => {
  if (sessionId === undefined) show(serviceId === undefined ? NOTHING : shown.filter((one) => one.serviceId !== serviceId));
});
