/** The machines whose usage a client shows. */
import type { ProgramRpcCall } from './program-models.ts';

export interface UsageClient {
  readonly call: ProgramRpcCall;
}

export interface UsageMachine {
  readonly id: string;
  readonly name: string;
  readonly client: UsageClient;
  readonly isReachable: boolean;
}
