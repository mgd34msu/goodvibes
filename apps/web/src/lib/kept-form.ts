/**
 * What is typed into a form and not sent yet, as the browser keeps it: it is there again after the form was closed,
 * another project was open or the page was loaded again. Not for keys and passwords, which are never written down.
 */
import { useCallback, useSyncExternalStore } from 'react';
import { errMsg } from './rpc-helpers.ts';
import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';
import { isStepUpCancelledError } from './step-up-rpc.ts';
import { emptiedSince } from './typed-text.ts';
import type { Notify } from './use-client-calls.ts';

const PREFIX = 'gv_form:';

/** By the name of the field. One that is missing was not touched. */
export type KeptForm = Readonly<Record<string, string | undefined>>;

/** Gives the fields that are to hold something else, `undefined` for one that is as if nobody had touched it. */
export type ChangeForm = (now: KeptForm) => KeptForm;

/** Also for browsers that store nothing: what is typed then stays as long as the page. */
const forms = new Map<string, KeptForm>();
/** The names of those that are on their way. */
const sent = new Set<string>();
const listeners = new Set<() => void>();

const tellAll = (): void => { for (const listener of listeners) listener(); };

function parse(stored: string | null): KeptForm {
  try {
    const typed = JSON.parse(stored ?? '{}') as unknown;
    if (typed === null || typeof typed !== 'object') return {};
    return Object.fromEntries(Object.entries(typed).filter(([, text]) => typeof text === 'string' && text !== ''));
  } catch {
    return {};
  }
}

function read(key: string): KeptForm {
  const typed = forms.get(key) ?? parse(safeGetLocalStorage(key));
  forms.set(key, typed);
  return typed;
}

function write(key: string, typed: KeptForm): void {
  forms.set(key, typed);
  if (Object.values(typed).some(Boolean)) safeSetLocalStorage(key, JSON.stringify(typed));
  else safeRemoveLocalStorage(key);
  tellAll();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useKeptForm(hostId: string, name: string): readonly [KeptForm, (change: ChangeForm) => void] {
  const key = `${PREFIX}${hostId}:${name}`;
  const now = (): KeptForm => read(key);
  const typed = useSyncExternalStore(subscribe, now, now);
  const type = useCallback((change: ChangeForm): void => {
    const before = read(key);
    write(key, { ...before, ...change(before) });
  }, [key]);
  return [typed, type];
}

/** To be called when these fields are sent. The change that comes of it takes them out, but not what was typed since. */
export function takenOut(fields: KeptForm): ChangeForm {
  const emptied = emptiedSince();
  return (now) => Object.fromEntries(Object.keys(fields).map((field) => {
    const [typed, was] = [now[field], fields[field]];
    return [field, typed === undefined || was === undefined ? typed : emptied(was)(typed) || undefined];
  }));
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

/** For a sign-out. */
export function forgetKeptForms(): void {
  forms.clear();
  try {
    for (const key of Object.keys(window.localStorage)) if (key.startsWith(PREFIX)) safeRemoveLocalStorage(key);
  } catch {
    // No storage, so nothing is kept in it.
  }
  tellAll();
}
