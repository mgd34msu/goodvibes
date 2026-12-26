/** Showing the hooks that run right now: they are read at once and after a lost connection, and the service tells what changes. */
import { HOOKS_RUNNING, type HooksThatCannotRun, type RunningHook, type RunningHooksAnswer } from '@goodvibes/contracts/hook-runs';
import type { GoodVibesClient } from './client.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { isUnknownMethod } from './usage-machines.ts';

export interface RunningHooksReader {
  readonly onHooks: (hooks: readonly RunningHook[]) => void;
  /** Told each time they are read. */
  readonly onCannotRun?: ((hooks: readonly HooksThatCannotRun[]) => void) | undefined;
  readonly onProblem: (error: unknown) => void;
  /** They are not shown any more. */
  readonly isGone?: (() => boolean) | undefined;
}

/** Hands over the hooks that run each time they change. Returns what ends that. */
export function followRunningHooks(
  client: Pick<GoodVibesClient, 'getState' | 'subscribeEvents' | 'subscribeState'>,
  call: ProgramRpcCall,
  { onHooks, onCannotRun, onProblem, isGone }: RunningHooksReader,
): () => void {
  let isOver = false;
  /** What is told while the answer to an older question is on its way is newer than the answer. */
  let reading = 0;
  let wasConnected = client.getState().connection === 'connected';

  const isStillShown = (): boolean => {
    if (!isOver && isGone?.()) end();
    return !isOver;
  };
  const read = (): void => {
    reading += 1;
    const asked = reading;
    call('hooks.running', {}).then(
      (answer) => {
        if (!isStillShown()) return;
        const { hooks, cannotRun = [] } = answer as RunningHooksAnswer;
        // What is told in between is only about those that run.
        onCannotRun?.(cannotRun);
        if (asked === reading) onHooks(hooks);
      },
      // A service up to 4.4.0 doesn't tell them.
      (err: unknown) => { if (asked === reading && isStillShown() && !isUnknownMethod(err)) onProblem(err); },
    );
  };
  const dropEvents = client.subscribeEvents(({ event }) => {
    const { type, hooks } = event as { readonly type: string; readonly hooks?: readonly RunningHook[] };
    if (type !== HOOKS_RUNNING || !hooks || !isStillShown()) return;
    reading += 1;
    onHooks(hooks);
  });
  const dropState = client.subscribeState(({ connection }) => {
    const isConnected = connection === 'connected';
    if (isConnected && !wasConnected && isStillShown()) read();
    wasConnected = isConnected;
  });
  function end(): void {
    isOver = true;
    dropEvents();
    dropState();
  }
  read();
  return end;
}
