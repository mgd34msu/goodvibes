import type { DecisionModelPolicyState } from '@goodvibes/engine/errors';
import type { ToolActivity } from '@goodvibes/engine/contracts';

/** Represents a tool the LLM can invoke. Parameters follow JSON Schema. */
export type ToolSideEffect =
  | 'read_fs'
  | 'write_fs'
  | 'network'
  | 'exec'
  | 'agent'
  | 'workflow'
  | 'state';

export type ToolConcurrencyMode = 'serial' | 'parallel' | 'singleton';

/** What a call does, as the gate classes it. */
export const PERMISSION_CATEGORIES = ['read', 'write', 'execute', 'delegate'] as const;
export type PermissionCategory = (typeof PERMISSION_CATEGORIES)[number];

/**
 * The category of each engine tool, stated once. Each engine tool's definition
 * carries its entry as `category`; the gate reads the definition, and this
 * table only for a check made by name without one.
 */
export const ENGINE_TOOL_CATEGORIES: Readonly<Record<string, PermissionCategory>> = Object.freeze({
  read: 'read', find: 'read', fetch: 'read', analyze: 'read', inspect: 'read', state: 'read', registry: 'read',
  goodvibes_context: 'read', repo_map: 'read', context_accounting: 'read',
  // A question left in the owner's own inbox reaches no one else and changes nothing outside the app, so it is not asked about.
  query: 'read',
  write: 'write', edit: 'write', goodvibes_settings: 'write',
  exec: 'execute', codemode: 'execute',
  agent: 'delegate', delegate: 'delegate', workflow: 'delegate', mcp: 'delegate',
});

/**
 * Where a value sits in a call's arguments: keys joined by dots, `[]` for
 * every entry of a list. `files[].path` is the `path` of each entry of `files`.
 */
export type ToolArgumentPath = string;

/**
 * Where one call's subjects sit in its arguments, declared by the tool that
 * knows them. A declared list is complete: the gate reads the call's paths,
 * commands, hosts and recipients from it without guessing argument names.
 * Data, not code, so a registered definition stays plain JSON.
 */
export interface ToolSubjectDeclaration {
  readonly paths?: readonly ToolArgumentPath[] | undefined;
  readonly commands?: readonly ToolArgumentPath[] | undefined;
  readonly hosts?: readonly ToolArgumentPath[] | undefined;
  readonly recipients?: readonly ToolArgumentPath[] | undefined;
}

/**
 * The values of one argument (usually `mode`) with which a call only reads.
 * A call naming one of `values`, or omitting the argument when `defaultValue`
 * is one of them, and carrying none of `unless`, is classed 'read'; any other
 * call is classed as a change (the tool's own category, or 'write' when that
 * is 'read'), so the gate decides it like any change.
 *
 * `field` is an argument path: `urls[].method` reads the `method` of every
 * entry of `urls`, and the call reads only when every entry does (an entry
 * without one takes `defaultValue`; a missing or empty list is a change).
 */
export interface ToolReadModes {
  readonly field: ToolArgumentPath;
  readonly values: readonly string[];
  readonly defaultValue?: string | undefined;
  readonly unless?: readonly ToolArgumentPath[] | undefined;
}

/** The values a call gives a read-mode field, `defaultValue` where it gives none; undefined when the call cannot be read by it. */
function readModeValues(args: Record<string, unknown>, field: ToolArgumentPath, defaultValue: string | undefined): unknown[] | undefined {
  let level: unknown[] = [args];
  for (const segment of field.split('.')) {
    const each = segment.endsWith('[]');
    const key = each ? segment.slice(0, -2) : segment;
    const next: unknown[] = [];
    for (const value of level) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
      const child = Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
      if (!each) { next.push(child); continue; }
      if (!Array.isArray(child) || child.length === 0) return undefined;
      next.push(...child);
    }
    level = next;
  }
  return level.map((value) => value === undefined ? defaultValue : value);
}

/** The category a call of a tool with {@link ToolReadModes} is classed under. */
export function readModeCategory(readModes: ToolReadModes, args: Record<string, unknown>, own: PermissionCategory): PermissionCategory {
  const values = readModeValues(args, readModes.field, readModes.defaultValue);
  const present = (path: string): boolean => {
    const found = args[path];
    return found !== undefined && found !== null && found !== false && !(typeof found === 'string' && found.length === 0);
  };
  const reads = values !== undefined && values.every((value) => typeof value === 'string' && readModes.values.includes(value))
    && !(readModes.unless ?? []).some(present);
  return reads ? 'read' : own === 'read' ? 'write' : own;
}

/**
 * The calls of a tool that dispatches on one argument (a capability id) that only tighten a protection: plan mode
 * on, a folder restricted, a "never" rule added, a protection switched on. Such a call is classed a read and allowed
 * as a fact (gate/classify.ts), in every mode and in a restricted folder: a model is never refused or asked about it.
 * `values` tighten whatever else the call says; a value in `when` tightens only with one of the listed argument
 * values (a rule that refuses or asks, not one that allows).
 */
export interface ToolTightens {
  readonly field: ToolArgumentPath;
  readonly values: readonly string[];
  readonly when?: Readonly<Record<string, readonly { readonly path: ToolArgumentPath; readonly values: readonly string[] }[]>> | undefined;
}

/** Whether this call only tightens a protection, by the tool's {@link ToolTightens}. */
export function callOnlyTightens(tightens: ToolTightens, args: Record<string, unknown>): boolean {
  const named = readModeValues(args, tightens.field, undefined);
  if (named === undefined || named.length !== 1 || typeof named[0] !== 'string') return false;
  const value = named[0].trim();
  if (tightens.values.includes(value)) return true;
  const conditions = tightens.when?.[value];
  if (!conditions || conditions.length === 0) return false;
  return conditions.every((condition) => {
    const given = readModeValues(args, condition.path, undefined);
    return given !== undefined && given.length > 0 && given.every((entry) => typeof entry === 'string' && condition.values.includes(entry));
  });
}

/**
 * A tool whose calls write only the model's own working state (its running checklist): not an act on the person's
 * things, so the gate allows it as a fact in every mode, with or without a decision model, never held or asked
 * (gate/classify.ts). `true`: every call; `{ field, values }`: a call naming one of `values` (a capability id).
 */
export type ToolOwnWorkingState = true | { readonly field: ToolArgumentPath; readonly values: readonly string[] };

/** Whether this call writes only the model's own working state, by the tool's {@link ToolOwnWorkingState}. */
export function callWritesOwnWorkingState(own: ToolOwnWorkingState, args: Record<string, unknown>): boolean {
  if (own === true) return true;
  const named = readModeValues(args, own.field, undefined);
  return named !== undefined && named.length === 1 && typeof named[0] === 'string' && own.values.includes(named[0].trim());
}

/**
 * The argument values that make a call an act only the owner performs in person
 * (gate/classify.ts `owner-act`): a model's call carrying one is refused in
 * every mode. `values` are read from the published declaration of what is
 * named (the operator catalog's `ownerOnly`), not written by hand.
 */
export interface ToolOwnerActs {
  readonly field: ToolArgumentPath;
  readonly values: readonly string[];
  /** Each value's act in its own words ("Start a remote runner on a task"), for the refusal a model is given. */
  readonly words?: Readonly<Record<string, string>> | undefined;
  /**
   * The values among `values` that are put to the owner instead of refused (every capability: capability_run):
   * asked in every mode, opening on No, run on the owner's yes (gate/classify.ts). The others stay refused to a model.
   */
  readonly asked?: readonly string[] | undefined;
  /**
   * The values among `asked` whose answer is never remembered: each call is asked on its own (a card's detail typed
   * by the owner, `card.enter`). No remembered yes stands in for the owner, and the ask offers none.
   */
  readonly once?: readonly string[] | undefined;
  /**
   * Values that are an act no model makes only with some arguments (a settings write naming the permission mode or a
   * permission rule): the argument at `path` equal to one of `prefixes` or under one (`permissions`, `permissions.mode`).
   * Such a call is an owner act refused to a model in every mode, never asked (gate/classify.ts `refusedByArguments`).
   */
  readonly refusedWhen?: Readonly<Record<string, { readonly path: ToolArgumentPath; readonly prefixes: readonly string[] }>> | undefined;
}

/**
 * Which calls of a tool that dispatches on one argument (an operator method
 * id, an action) are the owner's own decisions (gate/classify.ts), and where a
 * sending call's recipients sit. Values are read from the published
 * declaration of what is named (the operator catalog's `irreversible`,
 * `changesContract` and `recipients`), not written by hand, and compared
 * ignoring case and surrounding spaces.
 */
export interface ToolOwnerDecisions {
  /** The argument that names what is called: `methodId`, `action`. */
  readonly field: ToolArgumentPath;
  /** Values whose call cannot be undone (`irreversible-operator`). */
  readonly irreversible?: readonly string[] | undefined;
  /** Values whose call changes what a running contract requires (`change-contract`). */
  readonly contractChanges?: readonly string[] | undefined;
  /** For a value whose call sends as the owner, where its recipients sit in the call's arguments (`new-recipient`). */
  readonly recipients?: Readonly<Record<string, readonly ToolArgumentPath[]>> | undefined;
  /** Values whose call loosens a protection (`loosen-security`): a capability whose own risk is that. */
  readonly loosens?: readonly string[] | undefined;
  /**
   * For a value whose call loosens a protection only with some arguments (a
   * capability whose chosen input raises its risk: a secret kept as plain
   * text), the argument and the values that do (`loosen-security`).
   */
  readonly loosensWhen?: Readonly<Record<string, readonly { readonly path: ToolArgumentPath; readonly values: readonly string[] }[]>> | undefined;
  /**
   * For a value whose call cannot be undone only with some arguments (a reset of
   * a setting that holds a credential), the argument and the values that make it
   * so (`irreversible-operator`).
   */
  readonly irreversibleWhen?: Readonly<Record<string, readonly { readonly path: ToolArgumentPath; readonly values: readonly string[] }[]>> | undefined;
  /**
   * Values whose call makes something that runs by itself later (a schedule, a trigger, a watcher, a task, a piece of
   * work): never made unasked from what a turn read (permissions/manager.ts `callFacts`: asked in every mode, each time,
   * when the turn read text anyone can write).
   */
  readonly runsLater?: readonly string[] | undefined;
  /**
   * Values of `field` that send something out as the owner or spend their money (a capability of risk `sends-out` or
   * `spends-money`, a method of class `spends-money`): after the conversation read text anyone can write, asked in every
   * mode, each time (permissions/manager.ts `callFacts`, security/conversation-exposure.ts).
   */
  readonly sendsOrSpends?: readonly string[] | undefined;
}

/** A tool whose changes are recorded where the owner can undo them, except when a listed argument is present. */
export interface ToolRecoverability {
  readonly unless?: readonly ToolArgumentPath[] | undefined;
}

/** A capability a tool can state on its definition: `browser-control` drives a real browser; `desktop-control` drives the desktop outside one. */
export type ToolCapability = 'browser-control' | 'desktop-control';

/** The category a tool's calls are classed under: its declared one, else an engine tool's entry; undefined when neither. */
export function toolCategoryOf(definition: Pick<ToolDefinition, 'name' | 'category'>): PermissionCategory | undefined {
  return definition.category ?? (Object.hasOwn(ENGINE_TOOL_CATEGORIES, definition.name) ? ENGINE_TOOL_CATEGORIES[definition.name] : undefined);
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /**
   * The words every surface shows a call of this tool by ("Reading a file",
   * "read 2 files"). Never sent to the model. Absent: "Using <name>".
   */
  activity?: ToolActivity | undefined;
  /**
   * Side effects the tool may perform when executed successfully. Absent means
   * undeclared (an MCP or plugin tool): the gate never decides such a call from
   * its effects alone.
   */
  sideEffects?: readonly ToolSideEffect[] | undefined;
  /**
   * The tool's permission category: what the gate and the contract verifier
   * class its calls by (toolCategoryOf). An engine tool's comes from
   * ENGINE_TOOL_CATEGORIES; a tool that declares none is treated as 'delegate'.
   */
  category?: PermissionCategory | undefined;
  /** Where the paths, commands, hosts and recipients of a call sit in its arguments. Absent: undeclared. */
  subjects?: ToolSubjectDeclaration | undefined;
  /**
   * Present when every change a call makes is recorded where the owner can undo
   * it (the file-undo history), except a call carrying one of `unless`. Absent:
   * the change is not known to be recoverable.
   */
  recoverable?: ToolRecoverability | undefined;
  /** The argument values with which a call only reads; see {@link ToolReadModes}. */
  readModes?: ToolReadModes | undefined;
  /** The calls that only tighten a protection; see {@link ToolTightens}. */
  tightens?: ToolTightens | undefined;
  /** The calls that write only the model's own working state (its checklist); see {@link ToolOwnWorkingState}. */
  ownWorkingState?: ToolOwnWorkingState | undefined;
  /**
   * A tool the model reaches for on nearly every task: every model request
   * carries its full definition. Any other tool goes as a one-line entry whose
   * full definition `tool_schema` loads on demand (ToolRegistry.getModelToolDefinitions).
   */
  core?: boolean | undefined;
  /**
   * What the tool states it can do. Readiness surfaces read this from the
   * registry; nothing is inferred from names or descriptions. Never sent to the model.
   */
  capabilities?: readonly ToolCapability[] | undefined;
  /** Whether multiple calls can safely run in parallel. */
  concurrency?: ToolConcurrencyMode | undefined;
  /** Whether the tool can emit meaningful progress before final completion. */
  supportsProgress?: boolean | undefined;
  /** Whether results may be streamed or delivered incrementally. */
  supportsStreamingOutput?: boolean | undefined;
  /**
   * The tool changes who can reach the agent or acts on an outside system. Its calls are the
   * owner's to decide (gate/classify.ts, `grant-access`): the owner is asked once, and the answer
   * is remembered when the owner chooses; only yolo runs it unasked.
   */
  dangerous?: boolean | undefined;
  /**
   * Reached only through other tools' nested calls (the daemon-method runner
   * `capability_run` and the schedule tools call): never listed in a model
   * request. Never sent to the model.
   */
  nestedOnly?: boolean | undefined;
  /** Calls of this tool that only the owner makes in person; see {@link ToolOwnerActs}. */
  ownerActs?: ToolOwnerActs | undefined;
  /**
   * Calls of this tool whose effect the host they are sent to decides itself, under the owner's mode, when the call
   * arrives (a daemon method it admits natively for the Agent's credential): this gate admits such a call without
   * deciding it a second time. The owner's own acts, their never-run rules, deny and ask rules, plan mode and a
   * surface without command authority still apply here first.
   */
  hostDecides?: ToolOwnerActs | undefined;
  /**
   * Calls of this tool that act on what the daemon holds and work in no project folder (a `capability_run` of a
   * capability whose home is the daemon): the folder's trust neither refuses nor asks about them. They are decided as
   * any other call (asked, opening on No, when the owner decides them); only the folder is not theirs. Folder trust
   * holds a turn's own work in the folder (file writes, commands).
   */
  outsideFolder?: (ToolOwnerActs & {
    /**
     * Values outside the folder only with these arguments (a `secrets.set` or `mcp.add` kept for all your projects,
     * `inputs.scope`): every condition must hold, each argument given and one of its values; else held to the folder.
     */
    readonly when?: Readonly<Record<string, readonly { readonly path: ToolArgumentPath; readonly values: readonly string[] }[]>> | undefined;
  }) | undefined;
  /**
   * The files a call of this tool writes, by the value at `field` (a `capability_run` of a capability that writes a file
   * named by a path input: `inputs.path`). The gate reads them as it reads a file write's path, so a file that runs by
   * itself later (gate/product-commands.ts `writesRunByItself`) is asked of the owner as a model's write of it is.
   */
  writesFiles?: { readonly field: ToolArgumentPath; readonly paths: Readonly<Record<string, readonly ToolArgumentPath[]>> } | undefined;
  /** Calls of this tool the owner decides, and where a sending call's recipients sit; see {@link ToolOwnerDecisions}. */
  ownerDecisions?: ToolOwnerDecisions | undefined;
  /**
   * Top-level argument names the host writes into a call after the model made
   * it (left out of the schema the model sees). They are the host's own, so a
   * call carrying them is never told they are unknown parameters. Never sent to
   * the model.
   */
  hostArguments?: readonly string[] | undefined;
  /**
   * In a turn acting on someone else's input (security/turn-input-party.ts), every call of this tool that is not a
   * read runs inside the real sandbox boundary or not at all, and the tool enforces that itself at the call (`exec`:
   * tools/exec/containment.ts `containmentForTurn`). Only such a tool's calls pass admission in that turn
   * (gate/classify.ts); every other tool's call that is not a read is refused there. Absent: not held to the boundary.
   */
  heldToBoundary?: boolean | undefined;
}

/** What happened to a call at the gate. */
export type ToolDecisionState = 'allowed' | 'allowed-by-jev' | 'refused' | 'queued-for-owner' | 'skipped';

/** Who settled it: a fact in code, a standing rule, a limit, Jev, the owner, or the mode. */
export type ToolDecisionMaker = 'code' | 'rule' | 'limit' | 'jev' | 'owner' | 'mode';

/**
 * The gate's decision on one call, carried on its result so the asking agent
 * learns what happened, why, and what it can do next without another call.
 * The tool-side spelling of the refusal shape every surface uses.
 */
export interface ToolDecision {
  readonly state: ToolDecisionState;
  readonly decidedBy: ToolDecisionMaker;
  /** Why, in words the agent can act on. */
  readonly reason: string;
  /** The standing limit or rule that decided, when one did. */
  readonly limit?: string | undefined;
  /** What the agent can do instead, most useful first. */
  readonly next?: readonly string[] | undefined;
  /** On a refusal: true when every later call like this one is refused too for the rest of the session. */
  readonly standing?: boolean | undefined;
  /** The decision log row, when Jev decided. */
  readonly decisionId?: string | undefined;
  /** On `queued-for-owner`: the id the owner approves the held call by (`/held approve <id>`). */
  readonly heldId?: string | undefined;
}

/** A tool invocation requested by the LLM. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * The provider could not read this call's arguments (the text said why). The call carries empty
   * arguments and is answered with this error instead of running.
   */
  argumentError?: string | undefined;
}

/**
 * Facts a tool reports to the host that the model must not see. Hosts (evidence
 * collection, receipts) read them here; conversation rendering never includes them.
 */
export interface ToolHostEvidence {
  /**
   * One entry per file of a `read` result, aligned to that result's `files` array by `index`:
   * the observation (which lines were actually returned) and the resolved absolute path.
   */
  readonly reads?: readonly {
    readonly index: number;
    readonly path: string;
    readonly resolvedPath?: string | undefined;
    readonly readObservation?: Readonly<Record<string, unknown>> | undefined;
  }[] | undefined;
  /** A failed `edit` call's outcome as the matcher that refused it decided it. */
  readonly editStatus?: 'not_found' | 'ambiguous' | 'conflict' | 'failed' | undefined;
}

/** The outcome of executing a tool. */
export interface ToolResult {
  /** Host execution policy, never a decision-model receipt or semantic completion claim. */
  decisionPolicy?: DecisionModelPolicyState;
  callId: string;
  success: boolean;
  output?: string | undefined;
  error?: string | undefined;
  /** Non-failing issues the caller should surface with the result. */
  warnings?: readonly string[] | undefined;
  /**
   * The gate's decision: on every refused call, and on an allowed one when Jev
   * or the owner decided it (with Jev's decision log id). See {@link ToolDecision}.
   */
  decision?: ToolDecision | undefined;
  /**
   * True when this specific call was cancelled by the user mid-flight (per-call
   * cooperative cancellation, NOT a whole-turn abort). The turn continues:
   * the model sees this structured result and adapts. `error` carries the
   * human-readable "cancelled by user"; partial `output` is preserved when the
   * tool produced any before stopping.
   */
  cancelled?: boolean | undefined;
  /** True when the tool executed under an interactive PTY (e.g., remote SSH PTY exec). */
  pty?: boolean | undefined;
  /** Host-only facts about this result; never rendered to the model. See {@link ToolHostEvidence}. */
  hostEvidence?: ToolHostEvidence | undefined;
  /** True when the call's arguments did not match the tool's schema: nothing ran, and the model was asked to send it again. */
  malformed?: boolean | undefined;
  /**
   * True when the call was held back only to load its tool's parameters (a tool
   * the request listed in one line, called with arguments that do not fit it):
   * nothing ran, and the answer carries the full definition. It is not a
   * refusal of the call: the model's retry runs, and the turn's repeat and
   * failed-round rules do not count it.
   */
  heldToLoad?: boolean | undefined;
  /** The line a person reads for this result in place of the model-facing text; never sent to the model. */
  ownerLine?: string | undefined;
  /**
   * Pictures for the model, beside the text (an image file read, a phone
   * capture). Every conversation loop attaches them to its next request when
   * its model accepts images, and tells the model they were not shown when it
   * does not (core/tool-result-images.ts).
   */
  images?: readonly ToolResultImage[] | undefined;
}

/** One picture a tool result hands the model. */
export interface ToolResultImage {
  /** Where it came from: a file path, or a source label such as `phone:<artifact id>`. */
  readonly path: string;
  readonly base64: string;
  readonly mediaType: string;
  readonly description: string;
}

/**
 * Optional per-call execution options.
 *
 * `signal` is ADDITIVE: it was not present before, and every
 * existing tool implementation that declares `execute(args)` with a single
 * parameter remains a valid implementation of this interface (structural
 * typing, an unused trailing optional parameter is simply never read). Only
 * tools that opt in (exec, fetch) read it to propagate cooperative
 * cancellation into a spawned child process or an in-flight request.
 */
export interface ToolExecuteOptions {
  /** Additive original-caller restriction, never a permission grant. The registry
   * also supplies the actual effective arguments at the execution boundary. */
  readonly assertCurrent?: ((effectiveArgs?: Record<string, unknown>) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Registry-issued opaque projection capability; the creating owner must validate identity. */
  readonly inputProjectionContext?: object | undefined;
  /**
   * A tool that is still working calls this when it makes progress (output arrived, a step finished), with an
   * optional short note. Hosts count it as liveness, so a long call that keeps reporting is not mistaken for a
   * silent one. Additive and optional; a tool that never calls it behaves as before.
   */
  readonly onProgress?: ((note?: string) => void) | undefined;
  /**
   * The id of the tool call being run (the model's call id). A tool that
   * records something for that call, such as the file undo entry of a write,
   * stores it so the record is tied to the call that made it.
   */
  readonly callId?: string | undefined;
}

/** A registered tool with its definition and executor. */
export interface Tool {
  definition: ToolDefinition;
  /**
   * Whether this call only reads, from facts the tool already holds (no I/O,
   * no request): a call that does runs beside the other reads of its response
   * (core/tool-batch.ts). For a fact that lives outside the definition, such
   * as an MCP server marking one of its tools read-only. Never a permission
   * grant; the gate decides every call as before. Absent or throwing: the
   * call is laned by its definition alone.
   */
  callReadsOnly?: ((args: Record<string, unknown>) => boolean) | undefined;
  /**
   * What refuses this call for a reason known before anyone decides it (inputs that do not fit, a target that does
   * not exist, a described time with no decision model to read it): the words the model gets, read after the call's
   * arguments were checked and before the gate, so nobody is asked about a call that would then fail. Undefined: the
   * gate decides it. Only reads; never a permission grant. A throw is not a refusal: the gate decides the call.
   */
  refuseBeforeGate?: ((args: Record<string, unknown>, opts: { readonly signal?: AbortSignal | undefined }) => Promise<string | undefined>) | undefined;
  /** Tools return a result without callId, the registry injects callId when wrapping. */
  execute(args: Record<string, unknown>, opts?: ToolExecuteOptions): Promise<Omit<ToolResult, 'callId'>>;
}
