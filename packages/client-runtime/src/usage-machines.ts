/** The machines whose usage a client shows. */
import type { ProgramRpcCall } from './program-models.ts';
import { GoodVibesRpcError } from './rpc-error.ts';

export const USAGE_TIMEOUT_MS = 60_000;

export interface UsageClient {
  readonly call: ProgramRpcCall;
}

export interface UsageMachine {
  readonly id: string;
  readonly name: string;
  readonly client: UsageClient;
  readonly isReachable: boolean;
}

/** The GoodVibes on the other side is older than what is asked of it. */
export function isUnknownMethod(err: unknown): boolean {
  return err instanceof GoodVibesRpcError && (err.code === 'METHOD_NOT_FOUND' || err.status === 404);
}
