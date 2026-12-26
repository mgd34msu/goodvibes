/** The machines whose usage a client shows. */
import type { ProgramRpcCall } from './program-models.ts';

export interface UsageClient {
  readonly call: ProgramRpcCall;
}

export interface UsageMachine {
  readonly id: string;
  /** Under which ids a person may have chosen it before. */
  readonly formerIds?: readonly string[] | undefined;
  readonly name: string;
  readonly client: UsageClient;
  /** Another text when it is asked over another connection. */
  readonly connection?: string | undefined;
  readonly isReachable: boolean;
}
