import { useEffect, useRef, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { openExternalUrl } from '../lib/desktop-bridge.ts';
import { validateOAuthAuthorizationUrl } from '../lib/oauth-url.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { SubscriptionCard } from './SubscriptionCard.tsx';

/** A program that signs in by itself, started from GoodVibes. */
export type SignInProgram = 'claude-code' | 'antigravity';

interface SignInFlow {
  /** Missing until the program has been started. */
  readonly flowId?: string | undefined;
  readonly url?: string | undefined;
  readonly acceptsCode?: boolean | undefined;
  readonly message?: string | undefined;
}

export interface ProgramSignIn {
  readonly flow: SignInFlow | null;
  readonly code: string;
  readonly setCode: (code: string) => void;
  readonly start: (method?: string) => void;
  readonly sendCode: () => void;
  readonly cancel: () => void;
}

/** One program's sign-in. It is cancelled when the settings close or another host is shown. */
export function useProgramSignIn(input: {
  readonly client: GoodVibesClient | null;
  readonly isOpen: boolean;
  readonly program: SignInProgram;
  readonly programName: string;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}): ProgramSignIn {
  const { client, isOpen, program, programName, onNotify } = input;
  const [flow, setFlow] = useState<SignInFlow | null>(null);
  const [code, setCode] = useState('');
  const running = useRef<{ readonly client: GoodVibesClient; flowId?: string } | null>(null);

  const finish = (): void => {
    running.current = null;
    setFlow(null);
    setCode('');
  };
  const cancel = (): void => {
    const active = running.current;
    finish();
    if (active?.flowId) void active.client.call('auth.subscription.cancel', { flowId: active.flowId }).catch(() => {});
  };

  useEffect(() => cancel, [client, isOpen]);

  const start = async (method: string | undefined): Promise<void> => {
    if (!client) return;
    cancel();
    const attempt: { readonly client: GoodVibesClient; flowId?: string } = { client };
    running.current = attempt;
    setFlow({});
    try {
      const { flowId } = await client.call<{ flowId: string }>('auth.subscription.start', {
        provider: program,
        // The page the program opens can only return to it from a browser on its own machine.
        remote: client.getActiveRoute()?.kind !== 'loopback',
        ...(method ? { method } : {}),
      });
      if (running.current !== attempt) {
        void client.call('auth.subscription.cancel', { flowId }).catch(() => {});
        return;
      }
      attempt.flowId = flowId;
      setFlow({ flowId });
    } catch (err) {
      if (running.current !== attempt) return;
      finish();
      onNotify(errMsg(err), 'error');
    }
  };

  const flowId = flow?.flowId;
  useEffect(() => {
    const attempt = running.current;
    if (!flowId || !attempt) return undefined;
    let isBusy = false;
    let openedUrl: string | undefined;
    const look = async (): Promise<void> => {
      const state = await attempt.client.call<{
        status: string;
        message?: string;
        authorizationUrl?: string;
        acceptsCode?: boolean;
      }>('auth.subscription.status', { flowId });
      if (running.current !== attempt) return;
      if (state.status !== 'pending') {
        finish();
        if (state.status === 'authorized') onNotify(`${programName} connected.`, 'success');
        else onNotify(state.message ?? `${programName} sign-in ${state.status}.`, 'error');
        await attempt.client.refreshDrivers();
        return;
      }
      const url = state.authorizationUrl ? validateOAuthAuthorizationUrl(state.authorizationUrl) : undefined;
      if (url === null) {
        cancel();
        onNotify('Refused unsafe OAuth authorization URL (must be https:// or loopback http://).', 'error');
        return;
      }
      setFlow({ flowId, url, acceptsCode: state.acceptsCode, message: state.message });
      if (url && url !== openedUrl) {
        openedUrl = url;
        await openExternalUrl(url);
      }
    };
    const timer = setInterval(() => {
      if (isBusy) return;
      isBusy = true;
      void look().catch(() => {}).finally(() => {
        isBusy = false;
      });
    }, 1_500);
    return () => clearInterval(timer);
  }, [flowId]);

  const sendCode = async (): Promise<void> => {
    const attempt = running.current;
    const codeOrUrl = code.trim();
    if (!attempt?.flowId || !codeOrUrl) return;
    try {
      await attempt.client.call('auth.subscription.complete', { flowId: attempt.flowId, codeOrUrl });
      if (running.current === attempt) setCode('');
    } catch (err) {
      if (running.current === attempt) onNotify(errMsg(err), 'error');
    }
  };

  return { flow, code, setCode, start: (method) => void start(method), sendCode: () => void sendCode(), cancel };
}

/** A program's sign-in in the settings. */
export function ProgramSignInCard(props: {
  readonly signIn: ProgramSignIn;
  readonly title: string;
  readonly description: string;
  readonly signedIn: boolean;
  readonly signInLabel: string;
  readonly others: ReadonlyArray<{ readonly label: string; readonly method: string }>;
  readonly onSignOut: () => void;
}) {
  const { signIn } = props;
  const { flow } = signIn;
  return (
    <SubscriptionCard
      title={props.title}
      description={props.description}
      signedIn={props.signedIn}
      signInLabel={props.signInLabel}
      others={props.others.map(({ label, method }) => ({ label, run: () => signIn.start(method) }))}
      onSignIn={() => signIn.start()}
      onSignOut={() => {
        signIn.cancel();
        props.onSignOut();
      }}
      flow={flow ? {
        authorizationUrl: flow.url,
        linkLabel: 'Open sign-in page',
        note: flow.message ? ` ${flow.message}` : flow.url ? '' : 'Starting sign-in…',
        codeField: flow.acceptsCode === true,
        placeholder: 'Paste the code from the sign-in page...',
        reportsItself: true,
      } : null}
      onOpenLink={(url) => void openExternalUrl(url)}
      code={signIn.code}
      onCodeChange={signIn.setCode}
      onComplete={signIn.sendCode}
      onCancel={signIn.cancel}
    />
  );
}
