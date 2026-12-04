import { AsyncLocalStorage } from 'node:async_hooks';
import { types as nodeTypes } from 'node:util';
import type { SharedRegexTester } from '@goodvibes/engine/errors';
import type { PreparedConfigMutationReceipt } from '../config/manager.js';
import { captureOwnedJson, snapshotJudgmentInput } from '../gate/judgment-input.js';
import type { AutonomousChoiceProjection } from '../permissions/autonomous-input-projection.js';
import type { AutonomousToolSource } from '../permissions/autonomous.js';
import type {
  AutonomousNestedOwner,
  AutonomousPermissionAdmission,
  AutonomousPermissionOptions,
  PermissionManager,
} from '../permissions/manager.js';
import type { UntrustedIngest } from '../security/untrusted-content.js';
import { ToolError } from '../types/errors.js';
import type { Tool, ToolDefinition, ToolExecuteOptions, ToolResult } from '../types/tools.js';
import type {
  ProjectedToolCall,
  ToolInputProjector,
  ToolOwnedAdmissionEvidence,
  ToolPreparedSettingsMutation,
} from './input-projection.js';

/**
 * Shared types, capability state tables, and metadata capture helpers for ToolRegistry.
 * Leaf module: never imports from sibling registry modules or `./registry.js`.
 */

export interface PreparedToolCall {
  readonly callId: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly schemaRevision: string;
  readonly judgmentDecisionIds: readonly string[];
}

export interface PreparedExecution {
  readonly tool: Tool;
  readonly executor: Tool['execute'];
  readonly definitionRevision: string;
  readonly warnings: readonly string[];
  /** What the repair changed and which arguments it ignored, told to the model with the result. */
  readonly repairs: readonly string[];
  readonly unknownParameters: readonly string[];
  readonly projection: CapturedProjection;
  claimed: boolean;
}

export interface ProjectionRegistration {
  readonly tool: Tool;
  readonly revision: string;
  readonly projector: ToolInputProjector | null | undefined;
  readonly project: ToolInputProjector['project'] | undefined;
  readonly captureNativeReferences: ToolInputProjector['captureNativeReferences'] | undefined;
  readonly assertCurrent: (() => void) | undefined;
  readonly signal: AbortSignal | undefined;
}

/** A tool's definition as calls are prepared against it: captured once per definition object. */
export interface CapturedDefinition {
  readonly raw: unknown;
  readonly executor: Tool['execute'];
  readonly definition: ToolDefinition;
  readonly revision: string;
}

/** A pattern in an untrusted tool schema gets this long to test one argument before the call is refused. */
export const TOOL_SCHEMA_PATTERN_DEADLINE_MS = 1_000;

export interface CapturedProjection {
  readonly call: ProjectedToolCall;
  readonly registration: ProjectionRegistration;
  readonly tool: Tool;
  readonly executor: Tool['execute'];
  readonly definition: ToolDefinition;
  readonly rawDefinition: unknown;
  readonly definitionRevision: string;
  readonly captureCurrent: (() => void) | undefined;
  readonly preparationGuards: { readonly callbacks: Set<() => void>; revision: number };
  executionStarted: boolean;
  executionCurrent?: (() => void) | undefined;
  preparationSignal?: AbortSignal | undefined;
  readonly signal: AbortSignal | undefined;
  readonly assertCurrent: (() => void) | undefined;
  readonly nativeCurrent?: (() => void) | undefined;
  readonly nativeSchemaArgs?: ((args: Record<string, unknown>) => Record<string, unknown>) | undefined;
  readonly assertRepairedArgs: ((args: Record<string, unknown>) => void) | undefined;
  readonly release: (() => Promise<void>) | undefined;
  readonly executionContext: object | undefined;
  readonly admissionEvidence: ToolOwnedAdmissionEvidence | undefined;
  readonly settingsMutation: ToolPreparedSettingsMutation | undefined;
  readonly resultPublication: 'read-only' | undefined;
  released: boolean;
  claimed: boolean;
  releasePromise?: Promise<void>;
  preparation?: Promise<PreparedToolCall>;
}

export const applyIntrinsic = Reflect.apply;

export type ToolExecutionEffect = 'write' | 'send';

/** Original autonomous provenance. This restriction grants no separate effect authority. */
export interface CurrentToolAutonomySource {
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly assertCurrent: () => void;
}

/** Structural surface of a registry needed by ambient execution-proof helpers without circular imports. */
export interface ToolRegistryAmbientHost {
  has(name: string): boolean;
  definitionOf(name: string): ToolDefinition | undefined;
  previewDecision(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): ReturnType<PermissionManager['previewDecision']> | undefined;
  execute(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    opts?: ToolExecuteOptions,
  ): Promise<ToolResult>;
  executeNested(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    opts?: ToolExecuteOptions,
    restrictions?: Pick<ToolExecuteOptions, 'signal' | 'assertCurrent'>,
  ): Promise<ToolResult>;
}

export interface CurrentToolExecution {
  readonly name: string;
  readonly registry: ToolRegistryAmbientHost;
  readonly nestedOwner: AutonomousNestedOwner;
  readonly admissionGuard: () => void;
  readonly assertWorkspace?: (() => void) | undefined;
  readonly args: Record<string, unknown>;
  readonly assertCurrent: () => void;
  readonly assertEffect: (effect: ToolExecutionEffect) => void;
  readonly commitSettings?: (() => PreparedConfigMutationReceipt) | undefined;
  readonly commitSettingsPlan?: (() => Promise<PreparedConfigMutationReceipt>) | undefined;
  readonly settingsPresentation?: Readonly<{ previous: unknown; current: unknown }> | undefined;
  settingsReceipt?: PreparedConfigMutationReceipt | undefined;
  settingsRetired?: boolean | undefined;
  /**
   * The decided act was sent (noteCurrentToolEffectSent): its decision was complete, and checked whole, before the
   * effect ran. A change the effect itself makes (an import that changes permission settings) is not a change
   * underneath that decision, so the act's own answer is published even when the authority it ran under is stale after.
   */
  effectSent?: boolean | undefined;
  /** The invocation's own cancellation signal, checked at every checkpoint. */
  readonly signal: AbortSignal | undefined;
  /** The registered definition declares local reads as its only side effect. */
  readonly readOnlyDefinition: boolean;
  /** Set only by relaxCurrentToolReadFences; see there. */
  liveOnly?: boolean | undefined;
  /**
   * Untrusted content that nested calls brought in. Recording it while the
   * parent runs would change the exposure revision the parent's authority was
   * captured under, so it is recorded when the parent has finished.
   */
  readonly pendingIngests: UntrustedIngest[];
  /** Reads the body itself recorded through an untrusted-content port, held for the same reason. */
  readonly deferredIngests: (() => void)[];
  active: boolean;
  checking: boolean;
}

/** Mutable per-registry storage shared by registration, projection, preparation, and dispatch. */
export interface ToolRegistryProjectionState {
  readonly tools: Map<string, Tool>;
  readonly registrations: Map<string, ProjectionRegistration>;
  readonly projections: WeakMap<ProjectedToolCall, CapturedProjection>;
  readonly projectedArgs: WeakMap<object, CapturedProjection>;
  readonly prepared: WeakMap<PreparedToolCall, PreparedExecution>;
  readonly definitionRevisions: WeakMap<ProjectionRegistration, CapturedDefinition>;
  definitionSequence: number;
  patternTester: SharedRegexTester | undefined;
}

/** Bound host operations provided by ToolRegistry to dispatch helpers without importing ToolRegistry. */
export interface ToolRegistryDispatchHost {
  readonly registry: ToolRegistryAmbientHost;
  readonly state: ToolRegistryProjectionState;
  readonly consumeAdmission: (
    admission: AutonomousPermissionAdmission,
    call: PreparedToolCall,
  ) => () => void;
  readonly projectAutonomousChoices: (
    manager: PermissionManager,
    sourceId: string,
    callId: string,
    sourceOf: () => AutonomousToolSource,
    signal?: AbortSignal,
  ) => Promise<AutonomousChoiceProjection>;
  readonly admitAutonomous: (
    manager: PermissionManager,
    sourceId: string,
    current: PreparedToolCall,
    options: Omit<AutonomousPermissionOptions, 'preparedCall'>,
  ) => Promise<AutonomousPermissionAdmission>;
}

// Exact options identity is the invocation capability. No caller-visible field
// and no exported minting operation can construct an authentic body proof.
export const currentToolExecutions = new WeakMap<ToolExecuteOptions, CurrentToolExecution>();
export const settingsResultReceipts = new WeakMap<ToolResult, PreparedConfigMutationReceipt>();
/** Published results of calls whose decided act was sent (CurrentToolExecution.effectSent). */
export const effectSentResults = new WeakSet<ToolResult>();
/** Options of a call made through `executeNested`; its parent records what it ingested. */
export const nestedCallOptions = new WeakSet<ToolExecuteOptions>();
/** The registry running each call that has no admission proof, for runRegisteredTool. */
export const ordinaryCallRegistries = new WeakMap<ToolExecuteOptions, ToolRegistryAmbientHost>();
// Constructor-only owner identity, without a caller-writable registry property.
export const registryPermissionOwners = new WeakMap<ToolRegistryAmbientHost, PermissionManager>();
// Carries the same authentic body proof across trusted wrappers. It never
// creates authority, and cannot be cleared or replaced by a tool argument.
export const executingContext = new AsyncLocalStorage<
  { readonly proof: CurrentToolExecution; readonly options: ToolExecuteOptions } | undefined
>();

/** Metadata is inspected without invoking user-defined getters or proxy traps. */
function dataProperty(value: object, key: string, name: string): unknown {
  let owner: object | null = value;
  while (owner) {
    if (nodeTypes.isProxy(owner)) throw new ToolError('Proxy-backed autonomous metadata is unsupported', name);
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (descriptor) {
      if (!('value' in descriptor)) throw new ToolError('Accessor-backed autonomous metadata is unsupported', name);
      return descriptor.value;
    }
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  return undefined;
}

function plainMetadata(value: unknown, name: string, seen = new Set<object>()): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  if (nodeTypes.isProxy(value)) throw new ToolError('Proxy-backed autonomous metadata is unsupported', name);
  seen.add(value);
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if (!('value' in descriptor)) throw new ToolError('Accessor-backed autonomous metadata is unsupported', name);
    plainMetadata(descriptor.value, name, seen);
  }
}

export function preparationData(
  tool: Tool,
  name: string,
  freshness = false,
): { executor: Tool['execute']; definition: ToolDefinition; rawDefinition: unknown } {
  const definition = dataProperty(tool, 'definition', name);
  const execute = dataProperty(tool, 'execute', name);
  if (typeof execute !== 'function' || nodeTypes.isProxy(execute)) {
    throw new ToolError('Autonomous executor must be a data-backed function', name);
  }
  plainMetadata(definition, name);
  // Acquisition screens the definition. Freshness needs a new bounded
  // structural capture of its current canonical data, not another privacy decision on
  // the same bytes. The caller must compare it to that screened revision before
  // use; the complete descriptor walk above still rejects hidden accessors/proxies.
  return {
    executor: execute as Tool['execute'],
    rawDefinition: definition,
    definition: (freshness
      ? captureOwnedJson(definition, nodeTypes.isProxy)
      : snapshotJudgmentInput(definition)) as unknown as ToolDefinition,
  };
}
