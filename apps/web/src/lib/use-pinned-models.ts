/**
 * The pinned models and those chosen last. The service keeps them for every app. Up to 4.4.0 each browser had a list of its
 * own, which goes to each computer once. A sign-in for one chat may not see those of the service: there the browser keeps
 * its own.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { isRefused, isUnknownMethod, notPinned, pinModel, whyNotDone, withPin, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { PinnedModels } from '@goodvibes/contracts';
import { safeGetLocalStorage, safeSetLocalStorage } from './safe-browser.ts';
import { quietly } from './step-up-rpc.ts';
import { whenBack } from './on-reconnect.ts';

const KEPT_KEYS = { pinned: 'gv_pinned_models', recent: 'gv_recent_models' } as const;
/** The computers that have what this browser kept. */
const GIVEN_KEY = 'gv_pinned_models_given_to';
const MAX_RECENT = 8;

const NONE: PinnedModels = { pinned: [], recent: [] };

function storedList(key: string): readonly string[] {
  try {
    const stored: unknown = JSON.parse(safeGetLocalStorage(key) ?? '[]');
    return Array.isArray(stored) ? [...new Set(stored.flatMap((item: unknown) => (typeof item === 'string' && item.trim() ? [item.trim()] : [])))] : [];
  } catch {
    return [];
  }
}

const keptHere = (): PinnedModels => ({ pinned: storedList(KEPT_KEYS.pinned), recent: storedList(KEPT_KEYS.recent) });

async function readFrom(client: GoodVibesClient): Promise<PinnedModels> {
  const call: ProgramRpcCall = quietly(client);
  const { serviceId } = client.getState();
  const { pinned, recent } = keptHere();
  if (serviceId === undefined || storedList(GIVEN_KEY).includes(serviceId) || pinned.length + recent.length === 0) {
    return await call('models.pinned', {}) as PinnedModels;
  }
  const told = await call('models.pin', { models: pinned, pinned: true, chosen: recent }) as PinnedModels;
  safeSetLocalStorage(GIVEN_KEY, JSON.stringify([...storedList(GIVEN_KEY), serviceId]));
  return told;
}

export interface PinnedModelsHere extends PinnedModels {
  readonly toggle: (model: string) => void;
  /** Only for the list of the browser. The service notes by itself what a chat gets. */
  readonly noteChosen: (model: string) => void;
  readonly problem: string | undefined;
}

export function usePinnedModels(client: GoodVibesClient | null, isShown: boolean): PinnedModelsHere {
  const [lists, setLists] = useState(NONE);
  const [problem, setProblem] = useState<string | undefined>();
  const isOwn = useRef(false);
  /** Only the answer to what was asked last counts. */
  const turn = useRef(0);

  const read = useCallback(async (): Promise<void> => {
    if (!client) return;
    const mine = ++turn.current;
    let told: PinnedModels | undefined;
    let isOwnNow = false;
    try {
      told = await readFrom(client);
    } catch (err) {
      isOwnNow = isRefused(err, 'FORBIDDEN') || isUnknownMethod(err);
      if (isOwnNow) told = keptHere();
    }
    if (mine !== turn.current || !told) return;
    isOwn.current = isOwnNow;
    setLists(told);
  }, [client]);

  useEffect(() => {
    if (!client || !isShown) return undefined;
    setProblem(undefined);
    void read();
    const leave = client.subscribeEvents?.(({ event }) => {
      if (event.type === 'list.updated' && event.list === 'pinnedModels') void read();
    });
    const stopLooking = whenBack(client, () => void read());
    return () => {
      turn.current += 1;
      leave?.();
      stopLooking();
    };
  }, [client, isShown, read]);

  const toggle = (id: string): void => {
    const model = id.trim();
    if (!model || !client) return;
    const isPinned = !lists.pinned.includes(model);
    setLists(withPin(lists, model, isPinned));
    setProblem(undefined);
    // Taken down here, it doesn't go to the next computer either
    if (isOwn.current || !isPinned) safeSetLocalStorage(KEPT_KEYS.pinned, JSON.stringify(withPin(keptHere(), model, isPinned).pinned));
    if (isOwn.current) return;
    const mine = ++turn.current;
    pinModel(client, model, isPinned).then(
      (told) => { if (mine === turn.current) setLists(told); },
      (err: unknown) => {
        setProblem(whyNotDone(notPinned(model, isPinned), err));
        void read();
      },
    );
  };

  const noteChosen = (id: string): void => {
    const model = id.trim();
    if (!model || !isOwn.current) return;
    safeSetLocalStorage(KEPT_KEYS.recent, JSON.stringify([model, ...keptHere().recent.filter((one) => one !== model)].slice(0, MAX_RECENT)));
  };

  return { ...lists, toggle, noteChosen, problem };
}
