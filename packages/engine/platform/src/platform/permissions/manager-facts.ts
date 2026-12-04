import { readFileSync, realpathSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { delimiter, isAbsolute, resolve } from 'node:path';
import { channelWithoutProjectRefusalFor } from '../channels/channel-project.js';
import { configKeyFacts } from '../config/config-key-facts.js';
import { resolveGoodVibesDaemonHome, resolveGoodVibesHome } from '../config/goodvibes-home.js';
import { DEFAULT_CONFIG, type PermissionsToolConfig } from '../config/schema.js';
import { isSecretReferenceValue } from '../config/secret-bearing-config-keys.js';
import { readDotPath } from '../config/shared-config-tier.js';
import {
  callCommands,
  callRecipients,
  changesMcpTrust,
  classifyPaths,
  declaredRecoverable,
  declaredValues,
  hostDecidesCall,
  ownerActAsked,
  ownerActOnce,
  ownerActWordsOf,
  outsideAskBecause,
  reachesProductPastGate,
  type CallClass,
  type CallFacts,
  type OwnerOnlyKind,
} from '../gate/classify.js';
import { isStateMutation } from '../gate/policy/state-policy.js';
import type { ProductReachProbe } from '../gate/product-commands.js';
import { undeclaredSendRecipients } from '../gate/send-recipients.js';
import { effectPermittedForProvenance } from '../gate/surface-authority.js';
import type { CallSubjects, CommandClassification, PermissionDecision as LayeredPermissionDecision } from '../runtime/permissions/types.js';
import { splitRecipients } from '../security/owner-identity.js';
import { inDirectCall, turnInputParty } from '../security/turn-input-party.js';
import { hostSandboxAvailability } from '../tools/exec/sandbox.js';
import { assertProjectionCurrent, type ToolOwnedAdmissionEvidence } from '../tools/input-projection.js';
import { callOnlyTightens, callWritesOwnWorkingState, readModeCategory, toolCategoryOf, type ToolDefinition } from '../types/tools.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { canonicalJson } from '../utils/target-ref.js';
import { sessionApprovalKey } from './approval-rules.js';
import type { AutonomousToolSource } from './autonomous.js';
import { projectOfDecision } from './call-project.js';
import { assertPermissionActive } from './cancellation.js';
import {
  buildPermissionResult,
  OWNER_DESTINATION_KEYS,
  RULE_LAYERS,
  sessionOfCheck,
  TOOL_CONFIG_KEYS,
  type CallFactInput,
  type GateOptions,
  type ManagerDependencies,
  type ManagerSharedState,
  type PermissionConfigReader,
} from './manager-types.js';
import { runAnswersEveryQuestion, runHoldsForOwner } from './run-answerer.js';
import type { PermissionCategory, PermissionCheckResult, PermissionRequestAnalysis } from './types.js';
import { projectIdentity } from './user-rule-store.js';

let installedFilesCache: readonly string[] | undefined;

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/**
 * The installed product's own files, when this process runs from the installed product: its programs beside it
 * (`goodvibes`, `goodvibes-agent`, `goodvibes-daemon`) with their runtimes and the hashes the installer recorded for
 * them (`<name>.readers.json`, `daemon-installation.json`, which the daemon reads to know its programs), their kept and
 * incoming copies, and the library folder the daemon loads. A model's command or write naming one is asked each time,
 * in every mode: whoever writes these is the owner to any software on this account (docs/llms/40). Named file by
 * file, so the folder's other programs (`~/.local/bin` holds the person's own) are not touched. None from source.
 */
function installedProductFiles(): readonly string[] {
  if (installedFilesCache) return installedFilesCache;
  let exe: string;
  try { exe = realpathSync(process.execPath); } catch { exe = process.execPath; }
  const name = basenameOf(exe).replace(/\.exe$/, '');
  if (!['goodvibes', 'goodvibes-agent', 'goodvibes-daemon'].includes(name)) {
    installedFilesCache = [];
    return installedFilesCache;
  }
  const folder = resolve(exe, '..');
  const files: string[] = [];
  for (const base of ['goodvibes', 'goodvibes-agent', 'goodvibes-daemon']) {
    for (const suffix of ['', '.exe', '.bun', '.bun.json', '.bun.LICENSE.md', '.readers.json']) {
      for (const kept of ['', '.previous', '.incoming']) files.push(resolve(folder, `${base}${suffix}${kept}`));
    }
  }
  for (const kept of ['', '.previous', '.incoming']) files.push(resolve(folder, `daemon-installation.json${kept}`));
  files.push(resolve(folder, 'lib', `sqlite-vec-${process.platform}-${process.arch}`));
  installedFilesCache = files;
  return files;
}

/**
 * The GoodVibes home directories as this process resolves them (`<home>/.goodvibes` and the daemon's home), handed to
 * the classifier as a fact (gate/product-commands.ts reads no environment). Read per call: a test or a run may point
 * the home elsewhere while the process lives; two path resolutions, no I/O.
 */
export function productHomeDirectories(): readonly string[] {
  try {
    const root = resolveGoodVibesHome();
    return [resolve(root, '.goodvibes'), resolve(resolveGoodVibesDaemonHome(root)), ...installedProductFiles()];
  } catch {
    return [];
  }
}

/** Where a path really is: its real path, or its nearest existing folder's real path with the rest after it. */
function realPathOfPath(path: string): string {
  const rest: string[] = [];
  let existing = resolve(path);
  for (;;) {
    try { return resolve(realpathSync(existing), ...rest.reverse()); } catch {
      const parent = resolve(existing, '..');
      if (parent === existing) return resolve(path);
      rest.push(basenameOf(existing));
      existing = parent;
    }
  }
}

/** The most of a script file the classifier reads: a larger file is not known not to reach, so it counts. */
const PROBE_SCRIPT_BYTES = 256 * 1024;

/**
 * How the classifier may resolve a command's words (gate/product-commands.ts): links followed, a script file read
 * (bounded; one that cannot be read, or is larger, counts as reaching), the person's home. Read per call.
 */
export function productReachProbe(sandboxSetting?: unknown): ProductReachProbe {
  return {
    realPath: realPathOfPath,
    readText: (path) => {
      try {
        const stat = statSync(path);
        if (!stat.isFile() || stat.size > PROBE_SCRIPT_BYTES) return undefined;
        return readFileSync(path, 'utf8');
      } catch {
        return undefined;
      }
    },
    ...(process.env['HOME'] ? { home: process.env['HOME'] } : {}),
    hostNames: [hostname()],
    // The model's commands run inside a working sandbox only with the switch on and the host able to give one (the one
    // reading the exec tool makes, tools/exec/sandbox.ts); otherwise code the classifier cannot resolve counts.
    sandboxed: sandboxSetting === true && hostSandboxAvailability().available,
  };
}

/** The folders on this process's program search path. */
export function searchPathFolders(): readonly string[] {
  return (process.env['PATH'] ?? '').split(delimiter).filter((folder) => isAbsolute(folder));
}

/**
 * A call something outside the permission rules asks the owner about (`ownerAsk`: a tool server set to ask before a
 * call outside its limits, their Pre:tool hook): put to them, with that as why, never as "your rule says to ask you".
 * As released it is the owner's own standing "ask me", in every mode (YOLO included; held for them in Just vibes): the
 * card offers the usual remember options. A refusal stands.
 */
export function askedByOwnerRule(decided: CallClass, ownerAsk: string | undefined): CallClass {
  // As released: the owner's own rule outside the gate (a tool server's "ask on risk" level, their Pre:tool hook) puts the
  // call to them in every mode, YOLO included, as their standing "ask me" (held for them in just-vibes). A refusal stands.
  if (ownerAsk === undefined || (decided.kind === 'fact' && !decided.allow)) return decided;
  return decided.kind === 'owner-only' ? decided : { kind: 'owner-only', item: 'standing-ask', because: outsideAskBecause(ownerAsk) };
}

/**
 * Why something outside the gate asks the owner (a tool server's level, their hook), shown to them with the call: once. When it
 * is already the card's "Only you decide this" cause (askedByOwnerRule), it is not repeated among the reasons.
 */
export function withOwnerAsk(analysis: PermissionRequestAnalysis, ownerAsk: string | undefined, decided: CallClass): PermissionRequestAnalysis {
  if (ownerAsk === undefined) return analysis;
  if (decided.kind === 'owner-only' && decided.because === outsideAskBecause(ownerAsk)) return analysis;
  return { ...analysis, reasons: [...analysis.reasons, ownerAsk] };
}

/** Managed policy's verdict: allowed or refused by a policy rule, or undefined when none decided the call. */
export function managedVerdict(decision: LayeredPermissionDecision): boolean | undefined {
  return decision.sourceLayer === 'policy' ? decision.allowed : undefined;
}

/**
 * The paths, commands and hosts a call names, read where its tool declares
 * them; a kind the tool does not declare is left for the rule to find.
 */
export function callSubjects(args: Record<string, unknown>, definition: Pick<ToolDefinition, 'subjects'> | undefined): CallSubjects | undefined {
  const declared = definition?.subjects;
  if (!declared) return undefined;
  const paths = declaredValues(args, declared.paths);
  const hosts = declaredValues(args, declared.hosts);
  const commands = declaredValues(args, declared.commands);
  if (!paths && !hosts && !commands) return undefined;
  return { ...(paths ? { paths } : {}), ...(hosts ? { hosts } : {}), ...(commands ? { commands } : {}) };
}

/**
 * The fields of the host source a decision was made for, taken when it is
 * captured (a host may change its source object in place): the goal, the
 * criteria, the transcript's length, and the last message and selected diff,
 * each kept as the value itself (its identity), a cheap size and, serialised
 * once here, its text.
 */
export interface SourceFingerprint {
  readonly goal: unknown;
  readonly criteria: readonly unknown[] | undefined;
  readonly messages: number;
  readonly lastMessage: SourcePart;
  readonly diff: SourcePart;
}

/** One possibly large part of the source: the value as captured, its size, and its text serialised once at capture. */
interface SourcePart {
  readonly value: unknown;
  readonly size: number;
  readonly text: string | undefined;
}

/** A size read without walking the value: a string's or list's length, or an object's text content length and key count. */
function partSize(value: unknown): number {
  if (typeof value === 'string' || Array.isArray(value)) return value.length;
  if (!value || typeof value !== 'object') return -1;
  const content = (value as { content?: unknown }).content;
  const contentSize = typeof content === 'string' || Array.isArray(content) ? content.length : -1;
  return contentSize * 1024 + Object.keys(value).length;
}

function capturePart(value: unknown): SourcePart {
  return { value, size: partSize(value), text: value === undefined ? undefined : JSON.stringify(value) };
}

/**
 * Whether a part is still the captured one. The same value (by identity) of
 * the same size is taken as unchanged without serialising it, so a check costs
 * the same for any message or diff size; only a host that hands a different
 * object is compared by its text.
 */
function samePart(now: unknown, then: SourcePart): boolean {
  if (now === then.value) return partSize(now) === then.size;
  return (now === undefined ? undefined : JSON.stringify(now)) === then.text;
}

function sourceParts(value: unknown): { readonly source: Partial<AutonomousToolSource>; readonly messages: readonly unknown[] | undefined } {
  const source = (value && typeof value === 'object' ? value : {}) as Partial<AutonomousToolSource>;
  return { source, messages: Array.isArray(source.conversationContext) ? source.conversationContext : undefined };
}

/** Serialises the last message and the selected diff once, at capture; later checks use {@link sameSource}. */
export function sourceFingerprint(value: unknown): SourceFingerprint {
  const { source, messages } = sourceParts(value);
  return {
    goal: source.goal,
    criteria: Array.isArray(source.criteria) ? [...source.criteria] : undefined,
    messages: messages?.length ?? -1,
    lastMessage: capturePart(messages && messages.length > 0 ? messages[messages.length - 1] : undefined),
    diff: capturePart(source.selectedDiffContext),
  };
}

/**
 * Whether the host source now is the one a decision was made for: a field
 * compare against the captured fingerprint, never a copy or a schema parse of
 * the transcript, and no serialisation while the host keeps its objects.
 */
export function sameSource(now: unknown, then: SourceFingerprint): boolean {
  const { source, messages } = sourceParts(now);
  const criteria = Array.isArray(source.criteria) ? source.criteria : undefined;
  return source.goal === then.goal && (messages?.length ?? -1) === then.messages
    && criteria?.length === then.criteria?.length
    && (criteria ?? []).every((criterion, index) => criterion === then.criteria?.[index])
    && samePart(messages && messages.length > 0 ? messages[messages.length - 1] : undefined, then.lastMessage)
    && samePart(source.selectedDiffContext, then.diff);
}

/**
 * A session answer to an owner-only item is kept apart, so only it settles that
 * item again, and it covers that exact call: the arguments are part of the key,
 * so trusting one MCP server does not trust another.
 */
export function ownerOnlySessionKey(kind: OwnerOnlyKind, key: string, args: Record<string, unknown>): string {
  return `owner-only:${kind}|${key}|${canonicalJson(args)}`;
}

/**
 * The recipients one value names, as they are compared: a URL whole and as
 * written; anything else split at commas into addresses, lowercased and
 * without a display name (security/owner-identity.ts).
 */
export function recipientParts(value: string): string[] {
  const trimmed = value.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return [trimmed];
  return [...splitRecipients(trimmed)];
}

/** A settings projector's stand-in for a value it could not see (a daemon-owned key, a credential's posture). */
function unseenPrevious(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const marker = value as Readonly<Record<string, unknown>>;
  return marker['unavailable'] === true || marker['redacted'] === true;
}

/**
 * Whether a settings write loosens what one of its keys protects, by the key's
 * declared loosening rule (config-key-facts.ts): raising a spending limit,
 * turning the sandbox off, a looser permission mode. The prepared write's own
 * facts are read when the registry holds them (every key it changes, the
 * normalized value, the value it replaces); otherwise the engine settings
 * tool's arguments. A previous value the write could not see is read from this
 * process's settings. Cost per call: nothing for any other tool; one facts
 * lookup and one compare per key written.
 */
export function settingsWriteLoosens(
  toolName: string,
  args: Record<string, unknown>,
  evidence: ToolOwnedAdmissionEvidence | undefined,
  current: (key: string) => unknown,
): boolean {
  const writes: Array<{ readonly key: string; readonly next: unknown; readonly previous?: unknown }> = [];
  if (evidence?.kind === 'agent-settings') {
    const effect = evidence.effect;
    const seen = new Set<string>();
    // One setting carries its value (and what it replaces) at the top; a plan
    // or an import lists every change under `effects`, a daemon import under `remote.effects`.
    if (Object.hasOwn(effect, 'value')) {
      const previous = effect['previous'];
      writes.push({ key: evidence.key, next: effect['value'], ...(Object.hasOwn(effect, 'previous') && !unseenPrevious(previous) ? { previous } : {}) });
      seen.add(evidence.key);
    }
    const remote = effect['remote'];
    const lists = [effect['effects'], remote && typeof remote === 'object' ? (remote as Readonly<Record<string, unknown>>)['effects'] : undefined];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const change of list as unknown[]) {
        if (!change || typeof change !== 'object') continue;
        const { key, value } = change as { readonly key?: unknown; readonly value?: unknown };
        if (typeof key !== 'string' || seen.has(key)) continue;
        seen.add(key);
        writes.push({ key, next: value });
      }
    }
  } else if (toolName === 'goodvibes_settings' && typeof args.key === 'string' && (args.mode === 'set' || args.mode === 'reset')) {
    const key = args.key.trim();
    writes.push({ key, next: args.mode === 'set' ? args.value : readDotPath(DEFAULT_CONFIG, key).value });
  } else if (toolName === 'capability_run' && (args.id === 'settings.set' || args.id === 'settings.reset')) {
    // The System settings capabilities (capabilities/builtin/system-settings.ts): the same direction rule, the new value
    // read as the capability reads its typed text (JSON, then true, false, a number, else the text); a reset puts the default.
    const inputs = args.inputs && typeof args.inputs === 'object' ? args.inputs as Record<string, unknown> : {};
    const key = typeof inputs.key === 'string' ? inputs.key.trim() : '';
    if (key) {
      const text = typeof inputs.value === 'string' ? inputs.value.trim() : '';
      const typed = (): unknown => {
        try { return JSON.parse(text) as unknown; } catch { return /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : text; }
      };
      writes.push({ key, next: args.id === 'settings.set' ? typed() : readDotPath(DEFAULT_CONFIG, key).value });
    }
  }
  return writes.some(({ key, next, ...rest }) => {
    const loosens = configKeyFacts(key).loosens;
    return loosens !== undefined && loosens('previous' in rest ? rest.previous : current(key), next);
  });
}

/**
 * A System settings change (`capability_run` settings.set / settings.reset) that only puts a protection back: moving
 * the setting from its current value to the new one does not loosen it, and the move back would (its own facts,
 * config-key-facts.ts `loosens`). It applies at once, as any act that only tightens a protection does.
 */
export function settingsWriteOnlyTightens(toolName: string, args: Record<string, unknown>, current: (key: string) => unknown): boolean {
  if (toolName !== 'capability_run' || (args.id !== 'settings.set' && args.id !== 'settings.reset')) return false;
  const inputs = args.inputs && typeof args.inputs === 'object' ? args.inputs as Record<string, unknown> : {};
  const key = typeof inputs.key === 'string' ? inputs.key.trim() : '';
  const loosens = key ? configKeyFacts(key).loosens : undefined;
  if (!loosens) return false;
  let next: unknown;
  if (args.id === 'settings.reset') next = readDotPath(DEFAULT_CONFIG, key).value;
  else {
    const text = typeof inputs.value === 'string' ? inputs.value.trim() : '';
    try { next = JSON.parse(text) as unknown; } catch { next = /^-?\d+(?:\.\d+)?$/.test(text) ? Number(text) : text; }
  }
  const now = current(key);
  return JSON.stringify(now) !== JSON.stringify(next) && !loosens(now, next) && loosens(next, now);
}

/** The tasks an agent call would start, in order, as the key the delegation check asks by; undefined for any other call. */
export function delegatedTasks(toolName: string, args: Record<string, unknown>): string | undefined {
  if (toolName !== 'agent') return undefined;
  if (args.mode === 'spawn' && typeof args.task === 'string') return JSON.stringify([args.task]);
  if (args.mode !== 'batch-spawn' || !Array.isArray(args.tasks)) return undefined;
  const tasks = args.tasks.map((entry: unknown) => (entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>).task : undefined));
  return tasks.every((task): task is string => typeof task === 'string') ? JSON.stringify(tasks) : undefined;
}

export function policyClassification(category: PermissionCategory): CommandClassification {
  return category === 'read' ? 'read' : category === 'write' ? 'write' : 'escalation';
}

export function ownerDeniesTool(toolName: string, category: PermissionCategory, tools: PermissionsToolConfig | undefined): boolean {
  const key = TOOL_CONFIG_KEYS[toolName] ?? 'delegate';
  return tools?.[key] === 'deny' || (category === 'write' && tools?.write === 'deny');
}

/**
 * The permission category of one call: the tool's declared category
 * (toolCategoryOf its registered definition), narrowed by what these
 * arguments do. A tool that declares none is 'delegate'.
 */
export function getCategory(
  toolName: string,
  args: Record<string, unknown> = {},
  definition?: Pick<ToolDefinition, 'category' | 'readModes' | 'tightens' | 'ownWorkingState'>,
): PermissionCategory {
  // A call that only tightens a protection (plan mode on, a folder restricted, a "never" rule) is classed a read:
  // a restricted folder lets it through and classifyCall allows it as a fact; plan mode still refuses it (as released).
  if (definition?.tightens && callOnlyTightens(definition.tightens, args)) return 'read';
  // So is a write of the model's own checklist: its working state, not the person's things (classifyCall allows it).
  if (definition?.ownWorkingState && callWritesOwnWorkingState(definition.ownWorkingState, args)) return 'read';
  // inspect's scaffold creates its files through the write tool, which is asked about as a write itself.
  // A state call that writes (a value, a memory, a hook registration, a mode
  // change) is not the read the state tool's category names: it gets the
  // gate's full reading. The state tool's own read-only surface decides.
  if (toolName === 'state' && isStateMutation(args)) return 'write';
  // A schedule or trigger registers a command that later runs on its own, so
  // adding one is execution, not delegation.
  if (toolName === 'workflow' && ((args.mode === 'schedule' && args.scheduleAction === 'add') || (args.mode === 'hook-actions' && args.hookAction === 'add'))) return 'execute';
  // Changing what an MCP server may do is not the delegation a remembered
  // allow for the mcp tool was given for.
  if (changesMcpTrust(toolName, args)) return 'execute';
  const own = toolCategoryOf({ name: toolName, category: definition?.category }) ?? 'delegate';
  // A tool that names its read-only modes: a listed mode is a read, any other is decided as a change.
  return definition?.readModes ? readModeCategory(definition.readModes, args, own) : own;
}

/** The gate result a classification stands for; owner-only and judgment calls continue as not refused. */
export function policyResultOf(decided: CallClass, analysis: PermissionRequestAnalysis): PermissionCheckResult {
  if (decided.kind !== 'fact') return buildPermissionResult(true, false, 'config_policy', 'config_allow', analysis);
  const decision = decided.decision;
  switch (decided.basis) {
    case 'surface': return buildPermissionResult(false, false, 'boundary', 'boundary_surface_authority', analysis, { decision, detail: decision.reason });
    case 'owner-act': return buildPermissionResult(false, false, 'safety_check', 'owner_act', analysis, { decision, detail: decision.reason });
    case 'plan': return buildPermissionResult(false, false, 'runtime_mode', 'plan_mode', analysis, { decision });
    case 'mode': return buildPermissionResult(true, false, 'runtime_mode', 'mode_allow_all', analysis, { decision, preset: { preset: 'yolo', action: 'allow' } });
    case 'declared-effect': return buildPermissionResult(true, false, 'config_policy', 'config_allow', analysis, { decision, detail: decision.reason });
    case 'host': return buildPermissionResult(true, false, 'config_policy', 'config_allow', analysis, { decision, detail: decision.reason });
    case 'rule': case 'owner-rule': {
      const [layer, allowCode, denyCode, persisted] = RULE_LAYERS[decided.rule?.source ?? 'tool-setting'];
      return buildPermissionResult(decided.allow, persisted, layer, decided.allow ? allowCode : denyCode, analysis, { decision, detail: decision.reason });
    }
  }
}

/**
 * The folder of the project this decision is for: the one the turn or call
 * named (call-project.ts), else the settings owner's own. Rules are listed,
 * kept and matched for it, relative paths resolve in it, and asks name it.
 */
export function directoryHere(configReader: PermissionConfigReader): string | null {
  return projectOfDecision() ?? configReader.getWorkingDirectory();
}

export function absoluteReadPath(configReader: PermissionConfigReader, path: string): string {
  const directory = directoryHere(configReader);
  return directory ? resolve(directory, path) : path;
}

/**
 * The project part of a session-answer key: "allow for this session" is kept
 * for one session in one project, so a session id shared by mistake, or none,
 * never carries an answer into another project.
 */
export function projectKeyPrefix(): string {
  const project = projectOfDecision();
  return project === undefined ? '' : `project:${projectIdentity(project)}|`;
}

/**
 * Stable key for session-level "always approve" decisions.
 * Includes the most meaningful argument to distinguish different invocations.
 */
export function getApprovalKey(toolName: string, args: Record<string, unknown>, sessionId: string | undefined = sessionOfCheck.getStore()): string {
  // Session answers belong to the hosted session that gave them: the daemon shares one manager
  // across sessions, so an answer in one must not decide a call in another.
  const key = sessionApprovalKey(toolName, args);
  return `${projectKeyPrefix()}${sessionId === undefined ? key : `session:${sessionId}|${key}`}`;
}

/** The folder trust of the project this decision is for; a project whose trust cannot be resolved has none (non-reads refuse). */
export function trustHere(gate: GateOptions): GateOptions['workspaceTrust'] {
  const project = projectOfDecision();
  const resolver = gate.workspaceTrustFor;
  if (project === undefined || resolver === undefined) return gate.workspaceTrust;
  try { return resolver(project); }
  catch (error) {
    logger.warn('PermissionManager: the folder trust of a project could not be read; it is decided as having none', { project, error: summarizeError(error) });
    return undefined;
  }
}

/**
 * Whether the project this decision is for is restricted: its trust's own answer, and restricted too when a project
 * was named and its trust could not be resolved or read (an unreadable store never reads as "not restricted").
 */
export function restrictedHere(gate: GateOptions): boolean | undefined {
  const trust = trustHere(gate);
  if (trust === undefined) return projectOfDecision() !== undefined && gate.workspaceTrustFor !== undefined ? true : undefined;
  // A gate composed with no folder trust at all (null: a daemon comparison's, a capability gate's) holds no folder.
  return trust?.isRestricted?.();
}

export async function autonomousWorkspaceConstraint(gate: GateOptions, category: PermissionCategory, signal?: AbortSignal): Promise<() => void> {
  if (!Object.prototype.hasOwnProperty.call(gate, 'workspaceTrust')) return () => {};
  // The trust of the project this decision is for (call-project.ts), read once: a check made later reads the same owner.
  const resolver = projectOfDecision() !== undefined ? gate.workspaceTrustFor : undefined;
  const owner = trustHere(gate);
  const prepare = owner?.prepareAutonomousConstraint;
  if (owner === undefined && category !== 'read') throw new Error('Autonomous execution requires an explicit workspace trust capability');
  if (owner != null && typeof prepare !== 'function') throw new Error('Workspace trust capability cannot enforce current policy');
  const guard = await prepare?.call(owner, category, signal);
  const assertCurrent = () => {
    assertPermissionActive(signal);
    if ((resolver !== undefined ? gate.workspaceTrustFor !== resolver : gate.workspaceTrust !== owner)
      || owner?.prepareAutonomousConstraint !== prepare) throw new Error('Workspace trust capability changed');
    assertProjectionCurrent(guard);
  };
  assertCurrent();
  return assertCurrent;
}

export function surfaceAllows(gate: GateOptions, category: PermissionCategory, surface = gate.surfaceOf?.()): boolean {
  return category === 'read' || surface === undefined || effectPermittedForProvenance('write', { surfaceId: surface }).allowed;
}

/** The commands a `capability_run` of code.test or worktree.setup runs here, as `exec` takes them; undefined otherwise. */
export async function capabilityCommandsOf(
  configReader: PermissionConfigReader,
  state: Pick<ManagerSharedState, 'capabilityCommands'>,
  toolName: string,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>[] | undefined> {
  if (toolName !== 'capability_run' || state.capabilityCommands === null || (args['id'] !== 'code.test' && args['id'] !== 'worktree.setup')) return undefined;
  const commands = await state.capabilityCommands(args, directoryHere(configReader) ?? undefined).catch(() => undefined);
  assertPermissionActive(signal);
  return commands !== undefined && commands.length > 0 ? commands.map((command) => ({ ...command })) : undefined;
}

/**
 * Where the owner sends things to themselves: their mail addresses, their notification
 * webhooks and the default recipients their surfaces are set up with, read
 * from settings now, and the recipients they allowed earlier in this session.
 */
function knownRecipients(configReader: PermissionConfigReader, state: Pick<ManagerSharedState, 'allowedRecipients'>): ReadonlySet<string> {
  const session = `${projectKeyPrefix()}${sessionOfCheck.getStore() ?? ''}|`;
  const known = new Set<string>();
  for (const entry of state.allowedRecipients) if (entry.startsWith(session)) known.add(entry.slice(session.length));
  for (const key of OWNER_DESTINATION_KEYS) {
    let value: unknown;
    try { value = configReader.getSetting?.(key); } catch { continue; }
    for (const entry of Array.isArray(value) ? value : [value]) {
      if (typeof entry !== 'string') continue;
      // A webhook destination is stored as a reference to its URL: the URL is what a send names.
      const named = isSecretReferenceValue(entry) ? configReader.readStoredReference?.(entry) ?? null : entry;
      if (named !== null) for (const part of recipientParts(named)) known.add(part);
    }
  }
  return known;
}

/**
 * The facts the owner-only list reads from this process's settings and the
 * owner's answers: whether the call is a settings write that loosens its key,
 * and whether it sends to a recipient that is neither one of the owner's configured
 * destinations nor one they allowed this session. The recipients are the ones
 * the tool declares (callRecipients) and the ones code reads from a call no
 * declaration covers: a shell command that mails or posts a message, a
 * `fetch` to a messaging service, an MCP or plugin tool's recipient
 * arguments (gate/send-recipients.ts). Cost per call: one parse of each
 * command a call runs (and a read of each shell script it runs, from
 * `directory`), a walk of an undeclared tool's arguments, and a few settings
 * reads only when a recipient was found.
 */
export function ownerOnlyFacts(
  configReader: PermissionConfigReader,
  state: Pick<ManagerSharedState, 'allowedRecipients'>,
  toolName: string,
  args: Record<string, unknown>,
  definition: ToolDefinition | undefined,
  category: PermissionCategory,
  directory: string | undefined,
  evidence?: ToolOwnedAdmissionEvidence,
): {
  readonly loosensSetting: boolean;
  readonly newRecipient: boolean;
  readonly recipients: readonly string[];
  readonly productHomes: readonly string[];
  readonly productProbe?: ProductReachProbe;
  readonly searchPath: readonly string[];
} {
  const declared = callRecipients(args, definition);
  const commands = callCommands(toolName, args, definition);
  const read = undeclaredSendRecipients(toolName, args, definition, commands, category === 'read', directory);
  const recipients = declared === undefined || read === undefined ? undefined : [...declared, ...read];
  const known = recipients === undefined || recipients.length === 0 ? undefined : knownRecipients(configReader, state);
  // A tool that writes files reaches the GoodVibes homes and the installed product's files too (gate/classify.ts).
  const reaches = commands.length > 0 || toolName === 'write' || toolName === 'edit' || definition?.sideEffects?.includes('write_fs') === true;
  return {
    loosensSetting: settingsWriteLoosens(toolName, args, evidence, (key) => configReader.getSetting?.(key)),
    newRecipient: recipients === undefined || (known !== undefined && recipients.some((recipient) => recipientParts(recipient).some((part) => !known.has(part)))),
    recipients: recipients ?? [],
    // Where the GoodVibes home is, read here (the classifier is pure): a command naming a file there reaches past the gate.
    productHomes: reaches ? productHomeDirectories() : [],
    // How its words resolve (links, script files, the person's home), and where programs are found: read here too.
    ...(reaches ? { productProbe: productReachProbe(configReader.getSetting?.('sandbox.enabled')) } : {}),
    searchPath: searchPathFolders(),
  };
}

/** The facts one call is classified by, from values this decision already holds. */
export function buildCallFacts(deps: Pick<ManagerDependencies, 'configReader' | 'gate'>, i: CallFactInput): CallFacts {
  const paths = declaredValues(i.args, i.definition?.subjects?.paths);
  // Whose input the turn acts on, read where it is decided (security/turn-input-party.ts): someone else's turn runs
  // reads only, for every tool, whatever the mode (gate/classify.ts); a tool that holds such a call to the real
  // sandbox boundary itself (exec) is decided as usual and refused there when no boundary applies.
  // A caller's own request over the wire (a paired device's direct call; security/turn-input-party.ts
  // `asCallOutsideTurn`) is no turn: its door decided it by the one owner decision, and the act that door runs for it
  // as decided is not refused here as someone else's turn. Every turn, and every other call in that scope, is.
  const party = i.ownerConfirmed === true && inDirectCall() ? { party: 'owner' as const } : turnInputParty();
  // A call refused whatever anyone answers is refused before any question (gate/classify.ts): a channel conversation
  // with no project changing something.
  const channelWithoutProject = channelWithoutProjectRefusalFor(i.toolName);
  const ownerOnly = i.ownerOnly;
  const ownerOnlyBecause = i.ownerOnlyBecause;
  return {
    ...(party.party === 'other' ? { otherParty: party.who, ...(i.definition?.heldToBoundary === true ? { heldToBoundary: true } : {}) } : {}),
    ...(channelWithoutProject !== undefined ? { channelWithoutProject } : {}),
    tool: i.toolName,
    category: i.category,
    sideEffects: i.definition?.sideEffects,
    surface: i.surface,
    rule: i.mode === 'yolo' ? undefined : i.rule,
    paths: paths === undefined ? undefined : classifyPaths(paths, i.directory),
    recoverable: declaredRecoverable(i.definition, i.args),
    ownerOnly,
    untrustedRead: i.untrustedRead,
    declaredReadOnly: i.declaredReadOnly,
    ...(ownerOnlyBecause !== undefined ? { ownerOnlyBecause } : {}),
    ...(i.ownerOnly === 'owner-act' ? {
      ownerActWords: ownerActWordsOf(i.args, i.definition),
      ownerActAsked: ownerActAsked(i.args, i.definition),
      ownerActOnce: ownerActOnce(i.args, i.definition),
    } : {}),
    // A command that explicitly touches GoodVibes' own programs or home directory: answered each time.
    ...(i.ownerOnly === 'loosen-security' && reachesProductPastGate(i.toolName, i.args, i.definition, i.directory ?? undefined, productHomeDirectories(), productReachProbe(deps.configReader.getSetting?.('sandbox.enabled')))
      ? { ownerOnlyOnce: true } : {}),
    // A project whose trust cannot be read or resolved counts as restricted (fail closed), as on the autonomous path.
    workspaceRestricted: restrictedHere(deps.gate),
    // A run that answers every question itself (`--answer-permissions`) decides such a call here, by its script, and
    // sends it saying so: the daemon does not ask the owner again (permissions/run-answerer.ts). A run nobody answers
    // decides it here too, so one the owner must decide is held for them instead of waited on.
    hostDecides: hostDecidesCall(i.args, i.definition) && !runAnswersEveryQuestion() && !runHoldsForOwner(),
    onlyTightens: (i.definition?.tightens ? callOnlyTightens(i.definition.tightens, i.args) : false)
      || settingsWriteOnlyTightens(i.toolName, i.args, (key) => deps.configReader.getSetting?.(key)),
    ownWorkingState: i.definition?.ownWorkingState ? callWritesOwnWorkingState(i.definition.ownWorkingState, i.args) : false,
  };
}
