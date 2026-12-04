export { TurnHookOwner, bindTurnHookDispatcher } from './turn-ownership.js';
export type { HookDispatchOptions, HookWorkAdmission, TurnHookDispatcher } from './turn-ownership.js';
export type { HookExecutionOptions } from './execution.js';
export { HookDispatcher, hooksFileRefusal } from './dispatcher.js';
export type { HookRunnerDeps } from './dispatcher.js';
export {
  chainProblem,
  hookDefinitionProblem,
  hookPatternProblem,
  patternReachesDecisionPoint,
} from './validation.js';
export { ChainEngine } from './chain-engine.js';
export { HookActivityTracker } from './activity.js';
export { HookWorkbench, HooksFileAwaitingTrustError, createHookWorkbench } from './workbench.js';
export type { HooksFileTrustGate } from './workbench.js';
export { createHookApi, createHookApiDispatcher } from './hook-api.js';
export type {
  CreateHookApiOptions,
  HookApi,
  HookApiDispatcher,
  HookApiWorkbenchRuntime,
  HookContractRecord,
  HookContractSource,
  HookWorkbenchApi,
} from './hook-api.js';
export type {
  HookPhase,
  HookCategory,
  HookEventPath,
  HookPattern,
  HookEvent,
  HookResult,
  HookType,
  HookDefinition,
  ChainStep,
  HookChain,
  HooksConfig,
} from './types.js';
export type { HookActivityRecord } from './activity.js';
export { HookTraceStore } from './trace.js';
export { HOOK_TRACE_PROGRAM_WORDS, hookRunOutcome, hookTraceRecordOf, readHookTraceRecord } from './trace-words.js';
export type { HookTraceProgram, HookTraceRecord } from './trace-words.js';
export type { HookAuthoringAction, HookConfigInspection, HookSimulationResult, HooksFileDescription } from './workbench.js';
export type { HookExecutionMode, HookAuthority, HookPointContract } from './contracts.js';
export {
  listHookPointContracts,
  getHookPointContract,
  parseHookPath,
} from './contracts.js';
export { matchesEventPath, matchesMatcher, patternsOverlap } from './matcher.js';
export { safeEvaluate } from './chain-engine.js';
export {
  combinePreInputHookText,
  firePreInputHook,
  firePreShellHook,
  firePreBranchHook,
  firePreCompactManualHook,
  applyPostToolHookResult,
} from './dispatch-helpers.js';
export type {
  HookDispatcherFire,
  PreInputHookOutcome,
  PreShellHookOutcome,
  PreBranchHookOutcome,
  PreCompactManualHookOutcome,
  PostToolResultLike,
  ApplyPostToolHookResultOptions,
} from './dispatch-helpers.js';

import type { HookActivityTracker } from './activity.js';
import { HookDispatcher, type HookRunnerDeps } from './dispatcher.js';

/**
 * A dispatcher with the same runners the runtime builds: pass the agent
 * manager, tool LLM and project root to run `agent`, `prompt` and `ts` hooks.
 * A runner left out answers that it is not configured in this runtime.
 */
export function createHookDispatcher(config: HookRunnerDeps & {
  readonly activityTracker?: HookActivityTracker | undefined;
} = {}): HookDispatcher {
  const { activityTracker, ...runnerDeps } = config;
  return new HookDispatcher(runnerDeps, activityTracker);
}
