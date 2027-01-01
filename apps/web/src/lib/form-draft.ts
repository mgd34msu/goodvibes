/**
 * What is typed into a form and not sent yet, as the browser keeps it: it is there again after the form was closed,
 * another project was open or the page was loaded again. Not for keys and passwords, which are never written down.
 */
import { useCallback, useSyncExternalStore } from 'react';
import { keepFields } from './draft-autosave.ts';
import { FORMS } from './storage-keys.ts';
import { fieldsOf, hearWindows, keptText, tellWindows } from './draft-copies.ts';
import { errMsg } from './rpc-helpers.ts';
import { alsoForgotten } from './safe-browser.ts';
import { isStepUpCancelledError } from './step-up-rpc.ts';
import { emptiedSince } from './form-reset.ts';
import type { Notify } from './use-client-calls.ts';

/** By the name of the field. One that is missing was not touched. */
export type KeptForm = Readonly<Record<string, string | undefined>>;

/** Gives the fields that are to hold something else, `undefined` for one that is as if nobody had touched it. */
export type ChangeForm = (now: KeptForm) => KeptForm;

/** Also for browsers that store nothing: what is typed then stays as long as the page. */
const forms = new Map<string, KeptForm>();
/** The names of those that are on their way. */
const sent = new Set<string>();
/** What the change that is just being worked out takes out because it was sent. */
let arrived: KeptForm | undefined;
const listeners = new Set<() => void>();

const tellAll = (): void => { for (const listener of listeners) listener(); };

const parse = (stored: string | null): KeptForm =>
  Object.fromEntries(Object.entries(fieldsOf(stored)).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));

function read(key: string): KeptForm {
  const typed = forms.get(key) ?? parse(keptText(key));
  forms.set(key, typed);
  return typed;
}

function write(key: string, change: KeptForm): void {
  const before = read(key);
  const typed = { ...before, ...change };
  forms.set(key, typed);
  keepFields(key, typed, before);
  tellAll();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useKeptForm(hostId: string, name: string): readonly [KeptForm, (change: ChangeForm) => void] {
  const key = `${FORMS}${hostId}:${name}`;
  const now = (): KeptForm => read(key);
  const typed = useSyncExternalStore(subscribe, now, now);
  const type = useCallback((change: ChangeForm): void => {
    const before = read(key);
    arrived = undefined;
    const next = change(before);
    write(key, next);
    if (arrived) tellWindows(key, arrived);
  }, [key]);
  return [typed, type];
}

// What was sent in another window is not sent here once more.
hearWindows(FORMS, (key, fields) => {
  const mine = read(key);
  const gone = Object.entries(fields as KeptForm).filter(([field, text]) => text && mine[field] === text);
  if (gone.length > 0) write(key, Object.fromEntries(gone.map(([field]) => [field, undefined])));
});

/** To be called when these fields are sent. The change that comes of it takes them out, but not what was typed since. */
export function takenOut(fields: KeptForm): ChangeForm {
  const emptied = emptiedSince();
  return (now) => {
    arrived = fields;
    return Object.fromEntries(Object.keys(fields).map((field) => {
      const [typed, was] = [now[field], fields[field]];
      return [field, typed === undefined || was === undefined ? typed : emptied(was)(typed) || undefined];
    }));
  };
}

/**
 * Sends a form once at a time, also when it was closed and opened again meanwhile. What `work` says was done is shown
 * in any case, or why it wasn't.
 */
export function useSending(name: string, onNotify: Notify): readonly [boolean, (work: () => Promise<string>) => Promise<void>] {
  const isSending = (): boolean => sent.has(name);
  const send = async (work: () => Promise<string>): Promise<void> => {
    if (sent.has(name)) return;
    sent.add(name);
    tellAll();
    try {
      onNotify(await work(), 'success');
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    } finally {
      sent.delete(name);
      tellAll();
    }
  };
  return [useSyncExternalStore(subscribe, isSending, isSending), send];
}

alsoForgotten((isForgotten) => {
  for (const key of forms.keys()) if (isForgotten(key)) forms.delete(key);
  tellAll();
});
