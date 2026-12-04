import { types as nodeTypes } from 'node:util';
import type { ToolActivity } from '@goodvibes/engine/contracts';
import { firstJsonSchemaFailure } from '@goodvibes/engine/transport-http';
import type { JudgmentPort } from '@goodvibes/judgment';
import {
  consumeAutonomousAdmission,
  type AutonomousPermissionAdmission,
  type PermissionManager,
} from '../permissions/manager.js';
import { checkToolSchema, ToolContractVerifier } from '../runtime/tools/contract-verifier.js';
import type { ContractVerificationResult, ContractVerifierOptions } from '../runtime/tools/contract-verifier.js';
import {
  PERMISSION_CATEGORIES,
  type Tool,
  type ToolDefinition,
  type ToolExecuteOptions,
  type ToolResult,
} from '../types/tools.js';
import { revisionSource, type RevisionSource } from '../utils/revision.js';
import { formatRepairs } from './auto-repair.js';
import {
  ToolInputProjectionError,
  projectionFunction,
  projectionProperty,
  projectionSignal,
  type ProjectedToolCall,
  type ToolAdmissionEvidence,
  type ToolInputProjectionOptions,
  type ToolInputProjector,
  type ToolOwnedAdmissionEvidence,
  type ToolPreparedSettingsMutation,
  type ToolRegistrationOptions,
} from './input-projection.js';
import {
  executeNested as runExecuteNested,
  executeOwnerConfirmed as runExecuteOwnerConfirmed,
} from './registry-autonomous.js';
import {
  executePrepared as runExecutePrepared,
  executeToolCall,
} from './registry-dispatch.js';
import {
  assertPrepared as runAssertPrepared,
  assertProjected as runAssertProjected,
  assertProjectedSnapshot as runAssertProjectedSnapshot,
  isPreparedReadOnly as runIsPreparedReadOnly,
  prepareCall as runPrepareCall,
  projectCall as runProjectCall,
  readPreparedAdmissionEvidence as runReadPreparedAdmissionEvidence,
  readPreparedDefinition as runReadPreparedDefinition,
  readPreparedOwnedAdmissionEvidence as runReadPreparedOwnedAdmissionEvidence,
  readPreparedSettingsMutation as runReadPreparedSettingsMutation,
  releaseProjected as runReleaseProjected,
} from './registry-projection.js';
import {
  preparationData,
  registryPermissionOwners,
  type CapturedDefinition,
  type CapturedProjection,
  type PreparedExecution,
  type PreparedToolCall,
  type ProjectionRegistration,
  type ToolRegistryDispatchHost,
  type ToolRegistryProjectionState,
} from './registry-types.js';
import {
  createToolSchemaTool,
  deferredToolRefusal,
  oneLineDefinition,
  TOOL_SCHEMA_TOOL_NAME,
} from './tool-schema.js';

export type {
  CurrentToolAutonomySource,
  PreparedToolCall,
  ToolExecutionEffect,
} from './registry-types.js';
export {
  assertCurrentExecInvocation,
  assertCurrentToolEffect,
  assertCurrentToolExecution,
  assertCurrentToolInvocation,
  captureCurrentExecWorkspaceConstraint,
  claimCurrentToolSettingsDispatch,
  commitCurrentToolSettings,
  commitCurrentToolSettingsPlan,
  currentToolAutonomySource,
  currentToolExecuteOptions,
  currentToolSettingsPresentation,
  isInvocationAdmitted,
  nestedRefusalWords,
  noteCurrentToolEffectSent,
  previewRegisteredTool,
  relaxCurrentToolReadFences,
  runRegisteredTool,
} from './registry-execution-proof.js';
export { annotateRepairs } from './registry-dispatch.js';

/** Refuse a definition a provider or the gate cannot use, naming every problem. */
function assertRegistrableDefinition(definition: ToolDefinition): void {
  const problems = checkToolSchema(definition)
    .filter((violation) => violation.severity === 'error')
    .map((violation) => violation.message);
  if (definition.category !== undefined && !(PERMISSION_CATEGORIES as readonly string[]).includes(definition.category)) {
    problems.push(`Tool '${definition.name}': category '${String(definition.category)}' is not one of ${PERMISSION_CATEGORIES.join(', ')}.`);
  }
  if (problems.length > 0) throw new Error(`Tool '${definition.name}' cannot be registered:\n  ${problems.join('\n  ')}`);
}

/**
 * The display words of every tool registered in this process, by name. A tool
 * name means the same tool in every registry of the process, so the terminal
 * renderers, which draw calls without a registry at hand, read the words here.
 */
const toolActivityByName = new Map<string, ToolActivity>();

const toolDescriptionByName = new Map<string, string>();

/** How many registries of this process hold each tool name; the words go when the last one lets the name go. */
const registryHoldersByName = new Map<string, number>();

/** Records the words of the latest registration of a tool name: a word it does not declare is not kept from an earlier one. */
function recordToolWords(
  name: string,
  definition: { readonly activity?: ToolActivity | undefined; readonly description?: unknown },
): void {
  if (definition.activity) toolActivityByName.set(name, definition.activity);
  else toolActivityByName.delete(name);
  if (typeof definition.description === 'string' && definition.description.trim() !== '') {
    toolDescriptionByName.set(name, definition.description);
  } else {
    toolDescriptionByName.delete(name);
  }
}

function releaseToolName(name: string): void {
  const holders = (registryHoldersByName.get(name) ?? 1) - 1;
  if (holders > 0) {
    registryHoldersByName.set(name, holders);
    return;
  }
  registryHoldersByName.delete(name);
  toolActivityByName.delete(name);
  toolDescriptionByName.delete(name);
}

/** A registered tool's own description, by its name: what an ask about a tool with no display words is worded from. */
export function toolDescriptionOf(name: string): string | undefined {
  return toolDescriptionByName.get(name);
}

/** The display words a registered tool declared, by its name; undefined for a tool that declared none. */
export function toolActivityOf(name: string): ToolActivity | undefined {
  return toolActivityByName.get(name);
}

/** Tools sent in full under the lean `codemode-first` tool profile. */
const CODEMODE_FIRST_CORE_TOOLS: ReadonlySet<string> = new Set([
  'codemode',
  'read',
  'write',
  'edit',
  'exec',
  'agent',
  'query',
]);

/**
 * ToolRegistry - Central registry for all tools available to the LLM.
 * Manages registration, discovery, and execution of tools.
 */
export class ToolRegistry {
  private readonly projectionState: ToolRegistryProjectionState = {
    tools: new Map<string, Tool>(),
    registrations: new Map<string, ProjectionRegistration>(),
    projections: new WeakMap<ProjectedToolCall, CapturedProjection>(),
    projectedArgs: new WeakMap<object, CapturedProjection>(),
    prepared: new WeakMap<PreparedToolCall, PreparedExecution>(),
    definitionRevisions: new WeakMap<ProjectionRegistration, CapturedDefinition>(),
    definitionSequence: 0,
    patternTester: undefined,
  };
  private readonly dispatchHost: ToolRegistryDispatchHost;
  private registrationRevision = 0;
  readonly #revisionSource = revisionSource('tool registry', () => this.registrationRevision);
  /** Tools sent one line at a time that `tool_schema` (or a refused call) has since loaded; they go in full from then on. */
  private readonly loadedTools = new Set<string>();
  private fullDefinitionOf: ((name: string) => ToolDefinition | undefined) | undefined;
  /** Tools this registry does not hold because they run somewhere else, with why and where. */
  private readonly elsewhere = new Map<string, { readonly reason: string; readonly next: string }>();
  /** Tool projection profile: 'full' (default) or 'codemode-first' (minimal core set + codemode + tool_schema). */
  private toolProfile: 'full' | 'codemode-first' = 'full';

  /** Strict compositions bind their exact authority owner once; raw platform registries remain unbound. */
  constructor(expectedPermissionManager?: PermissionManager) {
    this.dispatchHost = {
      registry: this,
      state: this.projectionState,
      consumeAdmission: (admission, call) =>
        consumeAutonomousAdmission(admission, this, call, registryPermissionOwners.get(this)),
      projectAutonomousChoices: (manager, sourceId, callId, sourceOf, signal) =>
        manager.projectAutonomousChoices(sourceId, callId, sourceOf, this, signal),
      admitAutonomous: (manager, sourceId, current, options) =>
        manager.admitAutonomous(sourceId, current.name, current.args, {
          ...options,
          preparedCall: { registry: this, call: current },
        }),
    };
    if (expectedPermissionManager !== undefined) registryPermissionOwners.set(this, expectedPermissionManager);
    // Every registry answers `tool_schema` for the tools it lists in one line. It
    // is not part of list(), so a registry built from this one registers its own.
    this.register(createToolSchemaTool({
      definitionOf: (name) => this.definitionOf(name),
      fullDefinition: (name) => this.fullDefinitionOf?.(name),
      loaded: (names) => { for (const name of names) this.loadedTools.add(name); },
    }));
  }

  /**
   * Where `tool_schema` finds a tool's uncompacted definition when a product
   * shortened the registered one (the Agent compacts descriptions).
   */
  setFullDefinitionSource(fullDefinition: (name: string) => ToolDefinition | undefined): void {
    this.fullDefinitionOf = fullDefinition;
  }

  /** Set the tool definition profile sent to models ('full' or 'codemode-first'). */
  setToolProfile(profile: 'full' | 'codemode-first'): void {
    this.toolProfile = profile === 'codemode-first' ? 'codemode-first' : 'full';
  }

  /** Read the current tool definition profile. */
  getToolProfile(): 'full' | 'codemode-first' {
    return this.toolProfile;
  }

  /** Whether `codemode-first` projection is active for this profile and `codemode` is registered. */
  private isCodemodeFirstActive(profileOverride?: 'full' | 'codemode-first' | undefined): boolean {
    const activeProfile = profileOverride ?? this.toolProfile;
    return activeProfile === 'codemode-first' && this.projectionState.tools.has('codemode');
  }

  /** Whether a model request carries this tool's full definition: it is core in the active profile, or it was loaded. */
  private sentInFull(definition: ToolDefinition, profileOverride?: 'full' | 'codemode-first' | undefined): boolean {
    if (this.loadedTools.has(definition.name)) return true;
    if (this.isCodemodeFirstActive(profileOverride)) {
      return CODEMODE_FIRST_CORE_TOOLS.has(definition.name);
    }
    return definition.core === true;
  }

  /**
   * The tool definitions a model request carries:
   * - In `full` profile (default): core tools (`core: true`) and tools loaded this
   *   session in full, every other tool as a one-line entry, plus `tool_schema`.
   * - In `codemode-first` profile (when `codemode` is registered): only the lean
   *   core set (`codemode`, `read`, `write`, `edit`, `exec`, `agent`, `query`) plus
   *   any tool explicitly loaded this session and `tool_schema`, collapsing secondary
   *   tools behind `codemode` (`tools.*` / `searchTools()`) for ~3x lower prompt overhead.
   * Calls are always validated against the full registered schema.
   */
  getModelToolDefinitions(profileOverride?: 'full' | 'codemode-first' | undefined): ToolDefinition[] {
    // A tool other tools call nested (nestedOnly) is never offered to the model.
    const definitions = this.getToolDefinitions().filter((definition) => definition.nestedOnly !== true);
    const schemaTool = this.projectionState.tools.get(TOOL_SCHEMA_TOOL_NAME);

    if (this.isCodemodeFirstActive(profileOverride)) {
      const kept = definitions.filter((definition) => this.sentInFull(definition, profileOverride));
      return [
        ...kept,
        ...(schemaTool && !kept.some((d) => d.name === TOOL_SCHEMA_TOOL_NAME) ? [schemaTool.definition] : []),
      ];
    }

    if (definitions.every((definition) => this.sentInFull(definition, profileOverride))) return definitions;
    return [
      ...definitions.map((definition) => this.sentInFull(definition, profileOverride) ? definition : oneLineDefinition(definition)),
      ...(schemaTool ? [schemaTool.definition] : []),
    ];
  }

  /**
   * The answer to a call of a tool the request listed in one line and that is
   * not loaded yet. Its arguments are checked against the full definition: a
   * call that already fits it, or fits it once the repairs that need no
   * reading are made (a camelCase or alias name, JSON text for an object),
   * runs as usual (the tool is loaded from now on) and its result names the
   * repair, so a model that knew the parameters is not made to send the same
   * call twice. One that does not fit is not run: it is held to load
   * (`heldToLoad`), answered with what did not fit and the tool's full
   * definition so the model can send it again with real parameters. That is
   * not a refusal of the call: the turn loop does not block its retry or count
   * it as a failed round or a repeat. Undefined for any call that runs as
   * usual. A lookup, the format repairs and a schema check; no model request.
   */
  deferredCallRefusal(callId: string, name: string, args?: Record<string, unknown>): ToolResult | undefined {
    const away = this.projectionState.tools.has(name) ? undefined : this.elsewhere.get(name);
    if (away) {
      return {
        callId,
        success: false,
        error: `${away.reason} ${away.next}`,
        decision: { state: 'refused', decidedBy: 'code', reason: away.reason, next: [away.next], standing: true },
      };
    }
    const definition = this.projectionState.tools.get(name)?.definition;
    if (!definition || name === TOOL_SCHEMA_TOOL_NAME || this.sentInFull(definition)) return undefined;
    this.loadedTools.add(name);
    const full = this.fullDefinitionOf?.(name) ?? definition;
    const misfit = args === undefined ? 'no arguments were sent' : misfitOnceFormatRepaired(name, args, full);
    if (misfit === undefined) return undefined;
    return deferredToolRefusal(callId, full, misfit);
  }

  /**
   * Names tools that run somewhere else (another process's turn) and so are not
   * in this registry: a call to one is answered as refused, with `reason` and
   * `next`, instead of as an unknown tool. Nothing lists them and no request
   * carries them. A tool registered under the same name is unaffected.
   */
  declareElsewhere(names: readonly string[], refusal: { readonly reason: string; readonly next: string }): void {
    for (const name of names) this.elsewhere.set(name, refusal);
  }

  /** Every registration and removal as a revision source. */
  get revisionSource(): RevisionSource { return this.#revisionSource; }

  /**
   * Register a tool. Throws if a tool with the same name is already
   * registered, or if its definition would be refused by a provider or the
   * gate: a malformed parameter schema, a missing name or description, or a
   * category that is not one of the permission categories.
   */
  register(tool: Tool, opts?: ToolRegistrationOptions): void {
    const { definition } = preparationData(tool, 'registration');
    const name = definition.name;
    if (this.projectionState.tools.has(name)) throw new Error(`Tool '${name}' is already registered`);
    assertRegistrableDefinition(definition);
    const configured = opts === undefined ? undefined : projectionProperty(opts, 'inputProjection');
    // A supplied but missing projector is a protected registration, never an opt-out.
    const candidate = configured === undefined && opts !== undefined && Reflect.has(opts, 'inputProjection') ? null : configured;
    if (candidate !== undefined && candidate !== null && (typeof candidate !== 'object' || nodeTypes.isProxy(candidate))) {
      throw new ToolInputProjectionError('invalid');
    }
    const projector = candidate as ToolInputProjector | null | undefined;
    const project = projector ? projectionFunction<ToolInputProjector['project']>(projectionProperty(projector, 'project')) : undefined;
    if (projector && !project) throw new ToolInputProjectionError('invalid');
    const assertCurrent = projector ? projectionFunction<() => void>(projectionProperty(projector, 'assertCurrent')) : undefined;
    const captureNativeReferences = projector
      ? projectionFunction<NonNullable<ToolInputProjector['captureNativeReferences']>>(projectionProperty(projector, 'captureNativeReferences'))
      : undefined;
    const signal = projector ? projectionSignal(projectionProperty(projector, 'signal')) : undefined;
    if (!this.projectionState.tools.has(name)) registryHoldersByName.set(name, (registryHoldersByName.get(name) ?? 0) + 1);
    this.projectionState.tools.set(name, tool);
    recordToolWords(name, definition);
    this.projectionState.registrations.set(name, Object.freeze({
      tool,
      projector,
      project,
      captureNativeReferences,
      assertCurrent,
      signal,
      revision: `tool-input-projection:${++this.registrationRevision}`,
    }));
  }

  /**
   * Run contract verification on a single registered tool without re-registering.
   *
   * @param name - The tool name to verify.
   * @param opts - Optional verifier options.
   * @returns The verification result, or undefined if the tool is not registered.
   */
  async verifyContract(
    name: string,
    opts?: ContractVerifierOptions,
  ): Promise<ContractVerificationResult | undefined> {
    const tool = this.projectionState.tools.get(name);
    if (!tool) return undefined;
    const verifier = new ToolContractVerifier(opts);
    return verifier.verify(tool);
  }

  /**
   * Run contract verification on all registered tools.
   *
   * @param opts - Optional verifier options.
   * @returns Map of tool name -> ContractVerificationResult for every registered tool.
   */
  verifyAllContracts(
    opts?: ContractVerifierOptions,
  ): Promise<Map<string, ContractVerificationResult>> {
    const verifier = new ToolContractVerifier(opts);
    return verifier.verifyAll(this.list());
  }

  /** Every registered tool's full definition (the registry's own `tool_schema` aside). A model request uses {@link getModelToolDefinitions}. */
  getToolDefinitions(): ToolDefinition[] {
    return this.list().map((t) => t.definition);
  }

  /** Capture/project before conversation storage, repair, or any ordinary judgment. */
  async projectCall(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    opts?: ToolInputProjectionOptions,
  ): Promise<ProjectedToolCall> {
    return runProjectCall(this.projectionState, callId, name, args, opts);
  }

  /** Live owner callbacks run only before admission, never in the post-claim tail. */
  assertProjected(call: ProjectedToolCall): void {
    runAssertProjected(this.projectionState, call);
  }

  /** Callback-free final check for consumers composing several projected alternatives. */
  assertProjectedSnapshot(call: ProjectedToolCall): void {
    runAssertProjectedSnapshot(this.projectionState, call);
  }

  /** Idempotent resource release; refusal and callers that never execute must await it too. */
  async releaseProjected(call: ProjectedToolCall): Promise<void> {
    return runReleaseProjected(this.projectionState, call);
  }

  /** Own and repair before permission; no repair is permitted after admission. */
  async prepareCall(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    opts?: ToolInputProjectionOptions & { readonly port?: JudgmentPort },
  ): Promise<PreparedToolCall> {
    return runPrepareCall(this.projectionState, callId, name, args, opts);
  }

  /** Synchronous registration/snapshot check, suitable for the last admission boundary. */
  assertPrepared(call: PreparedToolCall): void {
    runAssertPrepared(this.projectionState, call);
  }

  /** Authenticate the exact prepared handle before exposing registration-owned facts. */
  readPreparedAdmissionEvidence(call: PreparedToolCall): ToolAdmissionEvidence | undefined {
    return runReadPreparedAdmissionEvidence(this.projectionState, call);
  }

  /** The common owner reads both closed backend fact variants without changing the legacy READ accessor. */
  readPreparedOwnedAdmissionEvidence(call: PreparedToolCall): ToolOwnedAdmissionEvidence | undefined {
    return runReadPreparedOwnedAdmissionEvidence(this.projectionState, call);
  }

  /** Read-only status belongs to the captured registration, never to caller arguments. */
  isPreparedReadOnly(call: PreparedToolCall): boolean {
    return runIsPreparedReadOnly(this.projectionState, call);
  }

  /** The captured registration's definition: the facts the gate classifies a call by. */
  readPreparedDefinition(call: PreparedToolCall): ToolDefinition {
    return runReadPreparedDefinition(this.projectionState, call);
  }

  /** The registered definition of a tool: the facts (category, effects, subjects) the gate decides its calls by. */
  definitionOf(name: string): ToolDefinition | undefined {
    return this.projectionState.tools.get(name)?.definition;
  }

  /**
   * The tool's own refusal of a call for a reason known before the gate decides it (`Tool.refuseBeforeGate`): the
   * words, or undefined when the gate decides it. A check that fails is no refusal.
   */
  async refusalBeforeGate(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string | undefined> {
    const refuse = this.projectionState.tools.get(name)?.refuseBeforeGate;
    if (!refuse) return undefined;
    try {
      return await refuse(args, { signal });
    } catch {
      return undefined;
    }
  }

  /**
   * How this registry's permission owner would decide one call now, without
   * running it: `PermissionManager.previewDecision` with the tool's registered
   * definition. Undefined for a registry bound to no permission owner.
   */
  previewDecision(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): ReturnType<PermissionManager['previewDecision']> | undefined {
    return registryPermissionOwners.get(this)?.previewDecision(name, args, this.definitionOf(name), signal);
  }

  /** Opaque backend binding, never part of the serializable permission evidence. */
  readPreparedSettingsMutation(call: PreparedToolCall): ToolPreparedSettingsMutation | undefined {
    return runReadPreparedSettingsMutation(this.projectionState, call);
  }

  /** Invoke the exact prepared executor/arguments immediately after its one-use admission claim. */
  async executePrepared(
    call: PreparedToolCall,
    admission: AutonomousPermissionAdmission | (() => void),
    opts?: ToolExecuteOptions,
  ): Promise<ToolResult> {
    return runExecutePrepared(this.dispatchHost, call, admission, opts);
  }

  /** A child receives its own recorded admission under the original live parent source. */
  async executeNested(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    opts?: ToolExecuteOptions,
    restrictions?: Pick<ToolExecuteOptions, 'signal' | 'assertCurrent'>,
  ): Promise<ToolResult> {
    return runExecuteNested(this.dispatchHost, callId, name, args, opts, restrictions);
  }

  /**
   * One call the owner confirmed in person: a form they filled in and answered yes
   * to. It is prepared, admitted and run on the same path as a nested call,
   * with no parent tool execution: the source is the owner's stated request,
   * and the admission carries their confirmation, so a deny rule or plan mode
   * still refuses but nobody is asked again. Only the owner's own input path
   * calls this; a model reaches tools through a turn or `executeNested`.
   */
  async executeOwnerConfirmed(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    request: {
      readonly goal: string;
      readonly criteria: readonly string[];
      readonly signal?: AbortSignal | undefined;
      /** The session the owner confirmed the call in; their remembered answers are read under it. */
      readonly sessionId?: string | undefined;
    },
  ): Promise<ToolResult> {
    return runExecuteOwnerConfirmed(this.dispatchHost, callId, name, args, request);
  }

  /**
   * Execute a named tool with the given arguments. Wraps errors in ToolResult.
   *
   * `opts.signal` cancels pending argument repair and passes through to
   * `tool.execute`, where tools that opt in (exec, fetch) read it. Callers
   * that don't have a cancellation signal (the common case) omit `opts`.
   */
  async execute(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    opts?: ToolExecuteOptions,
  ): Promise<ToolResult> {
    return executeToolCall(this.dispatchHost, callId, name, args, opts);
  }

  /**
   * Remove a registered tool. When `expected` is given, the tool is removed
   * only if it is still that exact registration (a later owner of the same
   * name is left alone). Returns whether a tool was removed.
   */
  unregister(name: string, expected?: Tool): boolean {
    const current = this.projectionState.tools.get(name);
    if (!current || (expected !== undefined && current !== expected)) return false;
    this.projectionState.tools.delete(name);
    this.projectionState.registrations.delete(name);
    this.registrationRevision++;
    releaseToolName(name);
    return true;
  }

  /** Returns true if a tool with the given name is registered. */
  has(name: string): boolean {
    return this.projectionState.tools.has(name);
  }

  /**
   * The registration options a tool was registered with, so a registry built
   * from this one (a worker's scoped registry) keeps the tool's input
   * projector instead of silently dropping it. Undefined for an ordinary tool.
   */
  registrationOptionsFor(name: string): ToolRegistrationOptions | undefined {
    const registration = this.projectionState.registrations.get(name);
    if (!registration || registration.projector === undefined) return undefined;
    return { inputProjection: registration.projector };
  }

  /** Returns all registered tools, except the registry's own `tool_schema`. */
  list(): Tool[] {
    return Array.from(this.projectionState.tools.values()).filter((tool) => tool.definition.name !== TOOL_SCHEMA_TOOL_NAME);
  }
}

/**
 * What does not fit when a call does not fit the tool's full schema, as sent nor once the format repairs are made;
 * undefined when it fits (the execution path makes the same repairs again and notes them in the result). A string
 * pattern this thread may not run (one only the isolated validator evaluates) is no misfit here: the call runs, and
 * the execution path's full validation answers it.
 */
function misfitOnceFormatRepaired(name: string, args: Record<string, unknown>, full: ToolDefinition): string | undefined {
  const misfit = (value: Record<string, unknown>): string | undefined => {
    const failure = firstJsonSchemaFailure(full.parameters, value);
    if (failure === undefined || (failure.expected.startsWith('pattern ') && failure.received !== 'non-matching string')) return undefined;
    const where = failure.path.replace(/^\$\.?/, '') || 'the arguments';
    if (failure.expected === 'required field') return `${where} is required and was not sent`;
    if (failure.expected === 'no additional property') return `${where} is not one of its parameters`;
    return `${where} should be ${failure.expected}, not ${failure.received}`;
  };
  const asSent = misfit(args);
  if (asSent === undefined) return undefined;
  try {
    const { fixed, repairs } = formatRepairs(name, args, full);
    return repairs.length > 0 && misfit(fixed) === undefined ? undefined : asSent;
  } catch {
    return asSent;
  }
}
