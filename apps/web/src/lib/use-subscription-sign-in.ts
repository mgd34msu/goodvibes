/** Signing in to a subscription: started here, done on the page of the provider, and noticed here by itself. */
import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl } from './desktop-actions.ts';
import { validateOAuthAuthorizationUrl } from './oauth-url.ts';
import { isStepUpRequiredError, quietly } from './step-up-rpc.ts';

const LOOK_EVERY_MS = 1_500;

interface StartedSignIn {
  readonly flowId: string;
  readonly authorizationUrl?: string | undefined;
  readonly verificationUri?: string | undefined;
  readonly userCode?: string | undefined;
  /** How often the provider may be asked. */
  readonly intervalSec?: number | undefined;
}

interface SignInState {
  readonly status: string;
  readonly message?: string | undefined;
}

interface OpenSignIn {
  readonly client: GoodVibesClient;
  readonly flowId: string;
  readonly address: string;
  /** To be typed on the page of the provider. Without one, the address or code of its last page can be pasted here. */
  readonly userCode?: string | undefined;
  readonly lookEveryMs: number;
}

export interface SubscriptionSignIn {
  readonly open: Pick<OpenSignIn, 'address' | 'userCode'> | null;
  readonly typed: string;
  readonly setTyped: (typed: string) => void;
  readonly start: () => Promise<void>;
  /** Whether it is done, by a press; missing while that is noticed by itself. */
  readonly look: (() => Promise<void>) | undefined;
  /** With the address or code that was typed. */
  readonly complete: () => Promise<void>;
  readonly cancel: () => Promise<void>;
  /** Gives it up without a word, because its form is gone. */
  readonly drop: () => void;
}

/** Nobody pressed anything for it, so it doesn't ask for the passkey. Where that is needed, the sign-in runs out by itself. */
const giveUp = (client: GoodVibesClient, flowId: string): void => {
  void quietly(client)('auth.subscription.cancel', { flowId }).catch(() => undefined);
};

export function useSubscriptionSignIn(input: {
  readonly client: GoodVibesClient | null;
  readonly provider: 'openai-codex' | 'github-copilot';
  /** As the texts call it. */
  readonly name: string;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onError: (err: unknown) => void;
  readonly onSignedIn: () => void;
}): SubscriptionSignIn {
  const { client, provider, name, onNotify, onError, onSignedIn } = input;
  const [open, setOpen] = useState<OpenSignIn | null>(null);
  const [typed, setTyped] = useState('');
  /** Looking needs the passkey here, so only a press looks. */
  const [isAskedFor, setIsAskedFor] = useState(false);
  /** What is open now. An answer about another one changes nothing. */
  const now = useRef<{ open: OpenSignIn | null; starts: number }>({ open: null, starts: 0 });

  const show = (next: OpenSignIn | null): void => {
    now.current.open = next;
    setOpen(next);
    setTyped('');
    setIsAskedFor(false);
  };

  const end = (flowId: string, { status, message }: SignInState): void => {
    if (now.current.open?.flowId !== flowId) return;
    show(null);
    if (status === 'authorized') {
      onNotify(message ?? `Signed in to ${name}.`, 'success');
      onSignedIn();
    } else if (status === 'cancelled') {
      onNotify(`The sign-in to ${name} is cancelled.`, 'info');
    } else {
      onNotify(message ?? `The sign-in to ${name} did not succeed.`, 'error');
    }
  };
  const latestEnd = useRef(end);
  latestEnd.current = end;

  const drop = (): void => {
    now.current.starts += 1;
    const before = now.current.open;
    if (!before) return;
    giveUp(before.client, before.flowId);
    show(null);
  };
  const latestDrop = useRef(drop);
  latestDrop.current = drop;
  useEffect(() => () => latestDrop.current(), [client]);

  useEffect(() => {
    if (!open) return undefined;
    const { flowId, lookEveryMs } = open;
    let isOver = false;
    let timer = 0;
    const look = async (): Promise<void> => {
      let state: SignInState | undefined;
      try {
        state = await quietly(open.client)('auth.subscription.status', { flowId }) as SignInState;
      } catch (err) {
        if (!isOver && isStepUpRequiredError(err)) {
          setIsAskedFor(true);
          return;
        }
        // A connection that is away for a moment does not end the sign-in.
      }
      if (isOver) return;
      if (state && state.status !== 'pending') latestEnd.current(flowId, state);
      else timer = window.setTimeout(() => void look(), lookEveryMs);
    };
    timer = window.setTimeout(() => void look(), lookEveryMs);
    return () => {
      isOver = true;
      window.clearTimeout(timer);
    };
  }, [open]);

  const start = async (): Promise<void> => {
    if (!client) return;
    drop();
    const mine = now.current.starts;
    try {
      const started = await client.call<StartedSignIn>('auth.subscription.start', { provider });
      if (mine !== now.current.starts) {
        giveUp(client, started.flowId);
        return;
      }
      const address = validateOAuthAuthorizationUrl(started.authorizationUrl ?? started.verificationUri ?? '');
      if (!address) {
        giveUp(client, started.flowId);
        onNotify(`The sign-in page of ${name} has no safe address, so it was not opened.`, 'error');
        return;
      }
      show({
        client,
        flowId: started.flowId,
        address,
        userCode: started.userCode,
        lookEveryMs: Math.max(LOOK_EVERY_MS, (started.intervalSec ?? 0) * 1_000),
      });
      // A code to type has to be read here first.
      if (!started.userCode) await openExternalUrl(address);
    } catch (err) {
      if (mine === now.current.starts) onError(err);
    }
  };

  const look = async (): Promise<void> => {
    if (!open) return;
    try {
      const state = await open.client.call<SignInState>('auth.subscription.status', { flowId: open.flowId });
      if (state.status !== 'pending') end(open.flowId, state);
      else if (now.current.open?.flowId === open.flowId) onNotify(`${name} has not finished the sign-in yet.`, 'info');
    } catch (err) {
      if (now.current.open?.flowId === open.flowId) onError(err);
    }
  };

  const complete = async (): Promise<void> => {
    const codeOrUrl = typed.trim();
    if (!open || !codeOrUrl) return;
    try {
      const state = await open.client.call<SignInState>('auth.subscription.complete', { flowId: open.flowId, codeOrUrl });
      if (state.status !== 'pending') end(open.flowId, state);
    } catch (err) {
      if (now.current.open?.flowId === open.flowId) onError(err);
    }
  };

  const cancel = async (): Promise<void> => {
    if (!open) return;
    try {
      // It may have succeeded just before.
      const { status, message } = await open.client.call<Partial<SignInState>>('auth.subscription.cancel', { flowId: open.flowId });
      end(open.flowId, status === 'authorized' ? { status, message } : { status: 'cancelled' });
    } catch (err) {
      if (now.current.open?.flowId === open.flowId) onError(err);
    }
  };

  return { open, typed, setTyped, start, look: isAskedFor ? look : undefined, complete, cancel, drop };
}
