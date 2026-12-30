/** For pages that read several things at once: how the passkey is asked for then. */
import type { GoodVibesClient, ProgramRpcCall } from '@goodvibes/client-runtime';
import { isStepUpCancelledError, isStepUpRequiredError, unwrapStepUpRawClient } from './step-up-rpc.ts';

/** What a page needs of the client to read something. */
export type Asker = Pick<GoodVibesClient, 'call'>;

/** The same, for what both apps have in common. */
export const callOf = (from: Asker): ProgramRpcCall => (method, params, options) => from.call(method, params, options);

/** `from`, for a page that says in the place of the answer what the person has to do so that it comes, and nothing more once that is done. */
export const sayingAwaited = (from: Asker, onAwaited: (awaits: string | undefined) => void): Asker => ({
  call: <T>(...[method, params, options, timeoutMs]: Parameters<GoodVibesClient['call']>): Promise<T> => (
    from.call<T>(method, params, { ...(typeof options === 'string' ? { idempotencyKey: options } : options), onAwaited }, timeoutMs)
  ),
});

/** It needs the passkey, and nobody was asked for it or the person closed the question. */
export const isPasskeyMissing = (err: unknown): boolean => isStepUpCancelledError(err) || isStepUpRequiredError(err);

/**
 * Reads what one press asked for. When several of its calls need the passkey they ask one after the other, and no more
 * once the person closed the question. `onStartedOver` is called when all of it is asked for anew with the passkey, so
 * that the answers hold what changed until then.
 */
export function askingInTurn(client: GoodVibesClient, onStartedOver?: () => void): Asker {
  const inTurn = workInTurn(client, onStartedOver);
  return { call: <T>(...args: Parameters<GoodVibesClient['call']>): Promise<T> => inTurn((from) => from.call<T>(...args)) };
}

/** The same for work that is done anew when its turn has come, for it can go on with what the one before it got. */
export function workInTurn(client: GoodVibesClient, onStartedOver?: () => void): <T>(work: (from: Asker) => Promise<T>) => Promise<T> {
  const raw = unwrapStepUpRawClient(client);
  let closed: unknown;
  let before: Promise<unknown> = Promise.resolve();
  let isAnswered = false;
  return async <T>(work: (from: Asker) => Promise<T>): Promise<T> => {
    try {
      const answer = await work(raw);
      isAnswered = true;
      return answer;
    } catch (err) {
      if (!isStepUpRequiredError(err)) throw err;
      if (!isAnswered) onStartedOver?.();
    }
    const asked = before.then(async () => {
      if (closed !== undefined) throw closed;
      const answer = await work(client);
      isAnswered = true;
      return answer;
    });
    before = asked.catch((err: unknown) => {
      if (isStepUpCancelledError(err)) closed = err;
    });
    return asked;
  };
}
