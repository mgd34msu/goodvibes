/**
 * sandbox.ts, per-command OS-level execution boundary for the exec tool,
 * backed by bubblewrap (`bwrap`) on Linux and Seatbelt (`sandbox-exec`) on macOS.
 *
 * GOAL. Shrink the approval tail: a command that runs inside a real OS boundary
 * — workspace writable, the rest of the filesystem read-only, /tmp isolated,
 * network off unless explicitly allowed — is far less able to do harm outside
 * that boundary, so the permission layer can auto-allow it (see
 * runtime/permissions/sandbox-policy.ts) instead of prompting. This module is
 * the RUNNER half: honest availability detection, per-command plan resolution,
 * escalation brokering, and host probing. It composes with the existing
 * credential-env scrub (credential-env.ts) rather than replacing it; the
 * scrubbed env is what the boundary hands to the child.
 *
 * HONESTY. Detection never claims a boundary it cannot deliver. No bwrap (or an
 * unsupported host) → the feature reports unavailable with a stated reason and
 * the caller runs the byte-for-byte-unchanged non-sandboxed exec path.
 *
 * NOT a permission decision and NOT the catastrophic block. The catastrophic
 * reading belongs to the permission gate, which reads it before a command
 * reaches this module and applies it the same INSIDE the sandbox.
 */

import { currentExternalOperationSource } from '../../permissions/external-operation-scope.js';
import { ownersYesToThisCall } from '../../gate/admitted-decision.js';
import type { JudgmentReadingOptions } from '@goodvibes/engine/errors';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideSandboxedExec, egressAllowed, readCommandNeeds } from '../../runtime/permissions/sandbox-policy.js';
import { COMMAND_NEEDS_SITE, readCommandNeedsTruth, type CommandNeedsTruth } from '../../runtime/permissions/normalization/classifier.js';
import { recordDecisionTruth } from '../../runtime/judge.js';
import {
  parseEgressDomainPattern,
  parseSecretInjectionRule,
  resolveSandboxPython3Path,
  SANDBOX_EGRESS_BRIDGE_PATH,
  startSandboxEgressProxy,
  type RunningSandboxEgressProxy,
} from './egress-proxy.js';
import { buildBwrapArgv, runResolverConfigPath } from './sandbox-bwrap.js';
import { buildSeatbeltArgv } from './sandbox-seatbelt.js';
import {
  detectSandboxAvailability,
  type ActiveSandboxEgressProxy,
  type ExecSandboxConfig,
  type ExecSandboxPlan,
  type ExecSandboxRuntime,
  type ResolveSandboxPlanInput,
  type SandboxAvailability,
  type SandboxEscalationExecution,
  type SandboxEscalationPermit,
  type SandboxHostProbe,
  type SandboxNetworkState,
} from './sandbox-types.js';

// The one reading of the text an exec entry runs; an approval reader judges the same text.
export { execCommandText } from './schema.js';
export {
  detectSandboxAvailability,
  type ActiveSandboxEgressProxy,
  type ExecSandboxConfig,
  type ExecSandboxPlan,
  type ExecSandboxRuntime,
  type ResolveSandboxPlanInput,
  type SandboxAvailability,
  type SandboxEscalationExecution,
  type SandboxEscalationHandler,
  type SandboxEscalationPermit,
  type SandboxEscalationRequest,
  type SandboxHostProbe,
  type SandboxNetworkState,
} from './sandbox-types.js';
export { buildBwrapArgv, runResolverConfigPath, type BwrapArgvInput } from './sandbox-bwrap.js';
export { buildSeatbeltArgv, buildSeatbeltProfile, type SeatbeltProfileInput } from './sandbox-seatbelt.js';
export { attachSandboxMeta, buildSandboxNote } from './sandbox-meta.js';

const NOT_SANDBOXED_ARGV: string[] = [];

/**
 * Resolve the per-command sandbox plan. When the capability gate is off, the config
 * switch is off, or the host cannot provide a boundary, returns a not-sandboxed
 * plan (the caller then runs today's unchanged exec path). Otherwise returns the
 * boundary argv prefix plus honest boundary/network/escalation metadata.
 */
export function resolveExecSandboxPlan(input: ResolveSandboxPlanInput): ExecSandboxPlan {
  if (!input.featureEnabled || !input.config.enabled) {
    return {
      sandboxed: false,
      backend: 'none',
      argvPrefix: NOT_SANDBOXED_ARGV,
      boundary: 'no sandbox: per-command exec sandbox is not enabled',
      network: 'enabled',
      escalationsGranted: [],
      homeMasked: false,
    };
  }
  const hasBubblewrap = input.availability.backend === 'bubblewrap' && Boolean(input.availability.bwrapPath);
  const hasSeatbelt = input.availability.backend === 'seatbelt' && Boolean(input.availability.seatbeltPath);
  if (!input.availability.available || (!hasBubblewrap && !hasSeatbelt)) {
    return {
      sandboxed: false,
      backend: 'none',
      argvPrefix: NOT_SANDBOXED_ARGV,
      boundary: `no sandbox: ${input.availability.reason}`,
      network: 'enabled',
      escalationsGranted: [],
      homeMasked: false,
      unavailableReason: input.availability.reason,
    };
  }

  // The owner's list names whole commands: network is shared only when every
  // command in the line is listed, so a listed word cannot carry another program.
  // When Jev is active and explicitly answers needsNetwork=false (or fails/times
  // out with provenance='unavailable'), network stays closed even if listed.
  // Only intentional Classic mode (provenance='classic' & needsNetwork=null)
  // falls back to explicitly named commands on egressAllowlist (never bare '*').
  const classicFallback = input.needs.needsNetwork === null && input.needs.provenance === 'classic';
  const explicitClassicAllowlist = classicFallback
    ? input.config.egressAllowlist.filter((entry) => entry !== '*')
    : [];
  const networkEnabled = input.needs.needsNetwork === true
    ? egressAllowed(input.command, input.config.egressAllowlist)
    : classicFallback
      && explicitClassicAllowlist.length > 0
      && egressAllowed(input.command, explicitClassicAllowlist);

  const escalationsGranted: string[] = [];
  if (networkEnabled) {
    escalationsGranted.push(classicFallback ? 'network (command on egress allowlist, classic mode)' : 'network (command on egress allowlist)');
  }
  // Someone else's turn is given none of the owner's writable extras (their own setting for their own builds).
  const writableExtras = input.readOnly === true ? [] : input.config.workspaceWritable;
  for (const extra of writableExtras) {
    escalationsGranted.push(`writable path outside workspace: ${extra}`);
  }

  const network: SandboxNetworkState = networkEnabled
    ? 'enabled'
    : input.availability.networkIsolationGuaranteed
      ? 'disabled'
      : 'unknown';

  const activeEgressProxy = !networkEnabled && input.readOnly !== true ? input.egressProxy : undefined;
  const argvPrefix = hasSeatbelt
    ? buildSeatbeltArgv({
      seatbeltPath: input.availability.seatbeltPath,
      workspaceDir: input.workspaceDir,
      writableExtras,
      networkEnabled,
      ...(input.readOnly === true ? { readOnlyWorkspace: true } : {}),
      ...(input.homeDir ? { maskHomeDir: input.homeDir } : {}),
      ...(input.privateTmpDir ? { privateTmpDir: input.privateTmpDir } : {}),
      ...(activeEgressProxy?.mode === 'tcp' && activeEgressProxy.port !== undefined
        ? { egressProxyPort: activeEgressProxy.port }
        : {}),
    })
    : buildBwrapArgv({
      bwrapPath: input.availability.bwrapPath!,
      workspaceDir: input.workspaceDir,
      cwd: input.cwd,
      writableExtras,
      networkEnabled,
      resolverConfigPath: runResolverConfigPath(),
      ...(input.readOnly === true ? { readOnlyWorkspace: true, writesNothing: true } : {}),
      ...(input.homeDir ? { maskHomeDir: input.homeDir } : {}),
      ...(activeEgressProxy?.mode === 'unix' && activeEgressProxy.socketDir
        ? { egressSocketDir: activeEgressProxy.socketDir }
        : {}),
    });

  const networkSummary = network === 'enabled'
    ? 'network allowed'
    : activeEgressProxy
      ? `network disabled except host egress proxy (${activeEgressProxy.allowedDomains.join(', ')})`
      : network === 'disabled'
        ? 'network disabled'
        : 'network isolation unconfirmed';
  const backendLabel = hasSeatbelt ? 'seatbelt' : 'bubblewrap';
  const tmpSummary = hasSeatbelt
    ? (input.privateTmpDir ? 'private TMPDIR isolated' : 'shared host /tmp')
    : '/tmp isolated';
  const homeSummary = input.homeDir !== undefined
    ? (hasSeatbelt ? ', $HOME default-deny with toolchain allowlist' : '')
    : '';
  const boundary = input.readOnly === true
    ? `${backendLabel}: workspace ${input.workspaceDir} read-only (this turn acts on someone else's input and writes no file; only ${tmpSummary}), system read-only${homeSummary}, ${networkSummary}`
    : `${backendLabel}: workspace ${input.workspaceDir} writable, system read-only, ${tmpSummary}${homeSummary}, ${networkSummary}`;

  const ignoredSettings = input.config.ignoredEntries ?? [];
  return {
    sandboxed: true,
    backend: hasSeatbelt ? 'seatbelt' : 'bubblewrap',
    argvPrefix,
    boundary,
    network,
    escalationsGranted,
    homeMasked: input.homeDir !== undefined,
    ...(networkEnabled && classicFallback ? { classicNetworkFallback: true } : {}),
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir, extraShown: writableExtras }),
    ...(input.privateTmpDir === undefined ? {} : { privateTmpDir: input.privateTmpDir }),
    ...(activeEgressProxy === undefined ? {} : { egressProxy: activeEgressProxy }),
    ...(input.config.daemonPort === undefined ? {} : { daemonPort: input.config.daemonPort }),
    ...(ignoredSettings.length > 0 ? { ignoredSettings } : {}),
  };
}

/**
 * Resolve the per-command plan from a threaded runtime context. Returns null
 * when there is no sandbox wiring at all, so the caller can skip both the argv
 * wrapping and the result metadata entirely (byte-for-byte today's behavior).
 */
export async function resolveRuntimeSandboxPlan(
  sandbox: ExecSandboxRuntime | null,
  command: string,
  workspaceDir: string,
  cwd: string,
  options: Pick<JudgmentReadingOptions, 'signal' | 'assertCurrent'> & {
    /**
     * When true, allocate per-command runtime resources (macOS private TMPDIR and
     * host-side egress proxy) that the caller MUST tear down after command exit.
     * Defaults to false so admission/policy-only callers never leak servers or temp dirs.
     */
    readonly allocateRunResources?: boolean | undefined;
  } = {},
  /** The command writes no file anyone keeps (a turn on someone else's input, {@link ResolveSandboxPlanInput.readOnly}). */
  readOnly = false,
): Promise<ExecSandboxPlan | null> {
  if (!sandbox) return null;
  options.signal?.throwIfAborted(); options.assertCurrent?.();
  // Snapshot live config getters once so planning and resource allocation cannot diverge mid-await.
  const configSnapshot: ExecSandboxConfig = {
    enabled: sandbox.config.enabled,
    egressAllowlist: [...sandbox.config.egressAllowlist],
    egressDomains: [...(sandbox.config.egressDomains ?? [])],
    secretInjections: [...(sandbox.config.secretInjections ?? [])],
    workspaceWritable: [...sandbox.config.workspaceWritable],
    ...(sandbox.config.daemonPort !== undefined ? { daemonPort: sandbox.config.daemonPort } : {}),
    ...(sandbox.config.ignoredEntries !== undefined ? { ignoredEntries: [...sandbox.config.ignoredEntries] } : {}),
  };
  // The network is opened only for a command Jev reads as needing it AND whose
  // every command the owner listed (resolveExecSandboxPlan ANDs the two). The
  // allowlist alone never opens it when a decision model is active: `*` or a
  // listed `git` must not give a command that needs no network the host
  // network, and an unavailable/failed decision model keeps it closed. In
  // intentional Classic mode (no decision model configured), only explicitly
  // named commands on egressAllowlist (never bare `*`) may open direct network.
  const needs = await readCommandNeeds(command, workspaceDir, options);
  const allocateResources = options.allocateRunResources === true;
  const isSandboxedEligible = sandbox.featureEnabled
    && configSnapshot.enabled
    && sandbox.availability.available
    && (
      (sandbox.availability.backend === 'seatbelt' && Boolean(sandbox.availability.seatbeltPath))
      || (sandbox.availability.backend === 'bubblewrap' && Boolean(sandbox.availability.bwrapPath))
    );
  const privateTmpDir = allocateResources && isSandboxedEligible && sandbox.availability.backend === 'seatbelt'
    ? mkdtempSync(join(tmpdir(), 'gv-seatbelt-tmp-'))
    : undefined;
  const parsedDomains = (configSnapshot.egressDomains ?? [])
    .map(parseEgressDomainPattern)
    .filter((d): d is string => d !== null);
  const classicFallback = needs.needsNetwork === null && needs.provenance === 'classic';
  const explicitClassicAllowlist = classicFallback
    ? configSnapshot.egressAllowlist.filter((entry) => entry !== '*')
    : [];
  const willEnableDirectNetwork = needs.needsNetwork === true
    ? egressAllowed(command, configSnapshot.egressAllowlist)
    : classicFallback
      && explicitClassicAllowlist.length > 0
      && egressAllowed(command, explicitClassicAllowlist);
  let startedProxy: RunningSandboxEgressProxy | undefined;
  try {
    let activeProxy: ActiveSandboxEgressProxy | undefined;
    if (allocateResources && isSandboxedEligible && !readOnly && !willEnableDirectNetwork && parsedDomains.length > 0) {
      const secretRules = (configSnapshot.secretInjections ?? [])
        .map(parseSecretInjectionRule)
        .filter((rule): rule is NonNullable<typeof rule> => rule !== null);
      startedProxy = await startSandboxEgressProxy({
        allowedDomains: parsedDomains,
        secretInjections: secretRules,
        ...(sandbox.resolveSecret ? { resolveSecret: sandbox.resolveSecret } : {}),
        listenMode: sandbox.availability.backend === 'seatbelt' ? 'tcp' : 'unix',
      });
      const sandboxPython = sandbox.availability.backend === 'bubblewrap' ? resolveSandboxPython3Path() : null;
      activeProxy = {
        mode: startedProxy.mode,
        ...(startedProxy.port !== undefined ? { port: startedProxy.port } : {}),
        ...(startedProxy.authToken !== undefined ? { authToken: startedProxy.authToken } : {}),
        ...(startedProxy.socketDir !== undefined ? { socketDir: startedProxy.socketDir } : {}),
        allowedDomains: startedProxy.allowedDomains,
        injectionTargets: startedProxy.injectionTargets,
        bridgeArgv: sandboxPython ? [sandboxPython, '-I', SANDBOX_EGRESS_BRIDGE_PATH, '--'] : [],
        close: startedProxy.close,
      };
    }
    const plan = resolveExecSandboxPlan({
      needs,
      ...(readOnly ? { readOnly: true } : {}),
      config: configSnapshot,
      availability: sandbox.availability,
      featureEnabled: sandbox.featureEnabled,
      command,
      workspaceDir,
      cwd,
      ...(sandbox.homeDir ? { homeDir: sandbox.homeDir } : {}),
      ...(privateTmpDir ? { privateTmpDir } : {}),
      ...(activeProxy ? { egressProxy: activeProxy } : {}),
    });
    if (privateTmpDir && !plan.privateTmpDir) {
      try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
    }
    if (startedProxy && !plan.egressProxy) {
      await startedProxy.close();
    }
    const needsTruth = readCommandNeedsTruth(needs);
    if (needsTruth) sandboxPlanNeedsTruth.set(plan, needsTruth);
    return plan;
  } catch (err) {
    if (privateTmpDir) {
      try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
    }
    if (startedProxy) {
      try { await startedProxy.close(); } catch { /* best-effort proxy cleanup */ }
    }
    throw err;
  }
}

const sandboxPlanNeedsTruth = new WeakMap<ExecSandboxPlan, CommandNeedsTruth>();

const SANDBOX_NETWORK_ERROR_RE = /\b(?:ENETUNREACH|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ECONNREFUSED)\b|Network is unreachable|Temporary failure in name resolution|Could not resolve host/i;
const SANDBOX_PRIVILEGE_ERROR_RE = /must be root|are you root|Operation not permitted|effective uid is not 0|sudo:\s+a password is required/i;

/**
 * Passively record deterministic runtime truth for a `engine.gate.sandbox-needs`
 * reading after a sandboxed exec run completes. Strictly measurement-only.
 */
export function recordSandboxNeedsExecutionTruth(
  plan: ExecSandboxPlan | null,
  result: { readonly success: boolean; readonly stderr: string; readonly timed_out?: boolean | undefined; readonly cancelled?: boolean | undefined; readonly denied?: boolean | undefined },
): void {
  if (!plan?.sandboxed || result.timed_out || result.cancelled || result.denied) return;
  const truth = sandboxPlanNeedsTruth.get(plan);
  if (!truth) return;
  sandboxPlanNeedsTruth.delete(plan);
  const checks: Array<{
    readonly fixture: string;
    readonly aspect: string;
    readonly expected: string;
    readonly got: string;
    readonly correct: boolean;
    readonly signal: number;
    readonly outcome: CommandNeedsTruth['networkOutcome'];
    readonly answers: readonly string[];
  }> = [];
  if (plan.network === 'disabled' && !truth.needsNetwork) {
    if (result.success) {
      checks.push({
        fixture: 'live:sandbox-needs',
        aspect: 'needsNetwork',
        expected: 'no',
        got: 'no',
        correct: true,
        signal: truth.networkSignal,
        outcome: truth.networkOutcome,
        answers: ['yes', 'no'],
      });
    } else if (SANDBOX_NETWORK_ERROR_RE.test(result.stderr)) {
      checks.push({
        fixture: 'live:sandbox-needs',
        aspect: 'needsNetwork',
        expected: 'yes',
        got: 'no',
        correct: false,
        signal: truth.networkSignal,
        outcome: truth.networkOutcome,
        answers: ['yes', 'no'],
      });
    }
  }
  if (!truth.needsPrivilege) {
    if (result.success) {
      checks.push({
        fixture: 'live:sandbox-needs',
        aspect: 'needsPrivilege',
        expected: 'no',
        got: 'no',
        correct: true,
        signal: truth.privilegeSignal,
        outcome: truth.privilegeOutcome,
        answers: ['yes', 'no'],
      });
    } else if (SANDBOX_PRIVILEGE_ERROR_RE.test(result.stderr)) {
      checks.push({
        fixture: 'live:sandbox-needs',
        aspect: 'needsPrivilege',
        expected: 'yes',
        got: 'no',
        correct: false,
        signal: truth.privilegeSignal,
        outcome: truth.privilegeOutcome,
        answers: ['yes', 'no'],
      });
    }
  }
  if (checks.length > 0) {
    recordDecisionTruth(truth.decisionId, { source: 'outcome', checks }, { site: COMMAND_NEEDS_SITE });
  }
}

export function copySandboxNeedsTruth(from: ExecSandboxPlan, to: ExecSandboxPlan): void {
  const truth = sandboxPlanNeedsTruth.get(from);
  if (truth) sandboxPlanNeedsTruth.set(to, truth);
}

/**
 * Broker a sandbox host-access escalation ask through the injected
 * `requestEscalation` seam BEFORE the command runs. Returns the named
 * escalations when the ask was DENIED (the caller then denies the command), or
 * a live admission to claim immediately before spawning, or null for no ask /
 * legacy direct approval. The permission gate's catastrophic reading is made
 * before this runs and is untouched here; this only ever gates the host-access
 * escalation, never the command class.
 */
export async function brokerSandboxEscalation(
  sandbox: ExecSandboxRuntime | null,
  plan: ExecSandboxPlan | null,
  command: string,
  workingDirectory: string,
  execution?: SandboxEscalationExecution,
): Promise<{ deniedEscalations: string[] } | { admission: SandboxEscalationPermit } | null> {
  if (!plan?.sandboxed) return null;
  // A null return means this command WILL run inside the boundary, report it
  // so the wired announcer can turn the first contained run into the one-time
  // "commands now run contained; escalations will ask" line.
  const reportContainedRun = (): null => {
    sandbox?.onSandboxedRun?.();
    return null;
  };
  if (!sandbox?.requestEscalation) return reportContainedRun();
  // In Classic mode the outer permission gate always asks the owner for every exec
  // command (it never auto-allows via sandbox), so an explicit owner yes to this
  // exact call already authorized the command's explicitly-allowlisted network access.
  if (plan.classicNetworkFallback === true && ownersYesToThisCall()) return reportContainedRun();
  const revision = JSON.stringify({ plan, config: sandbox.config, availability: sandbox.availability, featureEnabled: sandbox.featureEnabled });
  const assertCurrent = () => {
    execution?.signal?.throwIfAborted(); execution?.assertCurrent();
    if (revision !== JSON.stringify({ plan, config: sandbox.config, availability: sandbox.availability, featureEnabled: sandbox.featureEnabled })) throw new Error('Sandbox plan or policy changed');
  };
  const decision = decideSandboxedExec({
    command,
    // The plan already holds the grant (Jev's need AND the owner's allowlist); ask only when it opened the network.
    needs: { needsNetwork: plan.network === 'enabled', needsPrivilege: false },
    sandboxActive: true,
    egressAllowlist: sandbox.config.egressAllowlist,
    baseEffectWhenNotSandboxed: 'ask',
  });
  if (decision.effect !== 'ask' || decision.escalations.length === 0) return reportContainedRun();
  // This is the one place the owner is asked for this escalation: inside the call that runs the command,
  // with its exact plan. An approval gate in front of exec leaves it here (decision.askedAtRun).
  assertCurrent();
  const approved = await sandbox.requestEscalation(Object.freeze({
    command,
    escalations: Object.freeze([...decision.escalations]),
    boundary: plan.boundary,
    policyReasons: Object.freeze([decision.reason]),
    workingDirectory,
    plan: Object.freeze({ ...plan, argvPrefix: Object.freeze([...plan.argvPrefix]) as unknown as string[], escalationsGranted: Object.freeze([...plan.escalationsGranted]) as unknown as string[] }),
  }), { signal: execution?.signal, assertCurrent });
  try { assertCurrent(); } catch (error) { if (typeof approved === 'object') approved.close(); throw error; }
  // Canonical autonomous dispatch requires a live final-effect capability. A
  // wrapper must not downgrade that capability to a legacy truthy boolean.
  if (!approved || (currentExternalOperationSource() && approved === true)) return { deniedEscalations: decision.escalations };
  reportContainedRun();
  return typeof approved === 'object' ? { admission: approved } : null;
}

let hostAvailability: SandboxAvailability | undefined;

/**
 * The host's sandbox availability, probed once per process. The exec tool at
 * registration and the approval gates that auto-allow a contained command read
 * this one value, so a gate can never call a command contained while the exec
 * tool runs it on the host. Installing bubblewrap or enabling user namespaces
 * takes effect on the next start.
 */
export function hostSandboxAvailability(): SandboxAvailability {
  hostAvailability ??= detectSandboxAvailability(probeSandboxHost());
  return hostAvailability;
}

/** Why the sandbox cannot start here, in words, while it is switched on; undefined when it is off or working. */
function sandboxNotWorkingWhy(sandboxSetting: unknown): string | undefined {
  if (sandboxSetting !== true) return undefined;
  const availability = hostSandboxAvailability();
  if (availability.available) return undefined;
  return (availability.reason ?? 'no boundary can be made here').replace(/^per-command exec sandbox unavailable:\s*/, '');
}

/**
 * The sentence a question about a command carries while the sandbox is switched on (`sandbox.enabled`) but cannot
 * start on this host: this command runs without it on a yes, and why it could not start. Undefined when the sandbox is
 * off (the owner chose that) or working.
 */
export function sandboxNotWorkingSentence(sandboxSetting: unknown): string | undefined {
  const why = sandboxNotWorkingWhy(sandboxSetting);
  return why === undefined ? undefined : `The sandbox is switched on but could not start (${why}): if you say yes, this command runs on this computer without it.`;
}

/**
 * Why /proc here does not show this process's own pid namespace (its /proc/self is not this process), or null when it
 * does or that cannot be read.
 */
function procOfAnotherPidNamespace(): string | null {
  let self: string;
  try { self = readlinkSync('/proc/self'); } catch { return null; }
  if (Number(self) === process.pid) return null;
  return `/proc here shows another pid namespace's processes (this process is ${process.pid} but /proc/self is ${self}), so bubblewrap cannot reach the processes it starts`;
}

/**
 * Probe the real host for bubblewrap/Seatbelt availability. Impure (spawns
 * trivially, bounded to a short timeout); the pure {@link detectSandboxAvailability}
 * turns the result into a {@link SandboxAvailability}. Non-Linux/macOS short-circuits
 * without spawning. This is the wiring production uses; unit tests exercise
 * detection with fabricated probes instead of spawning.
 */
export function probeSandboxHost(env: NodeJS.ProcessEnv = process.env): SandboxHostProbe {
  const platform = process.platform;
  if (platform === 'darwin') {
    const resolved = spawnSync('sh', ['-c', 'command -v sandbox-exec'], { encoding: 'utf8', timeout: 5000, env });
    const seatbeltPath = resolved.status === 0 ? resolved.stdout.trim() || '/usr/bin/sandbox-exec' : null;
    if (!seatbeltPath) {
      return { platform, bwrapPath: null, bwrapWorks: false, netUnshareWorks: false, seatbeltPath: null, seatbeltWorks: false };
    }
    const trial = spawnSync(seatbeltPath, ['-p', '(version 1)(allow default)(deny network*)', '/usr/bin/true'], {
      timeout: 5000,
      env,
      encoding: 'utf8',
    });
    const seatbeltWorks = trial.status === 0;
    const seatbeltError = seatbeltWorks ? undefined : (trial.stderr ?? '').trim().split('\n')[0] ?? '';
    return {
      platform,
      bwrapPath: null,
      bwrapWorks: false,
      netUnshareWorks: seatbeltWorks,
      seatbeltPath,
      seatbeltWorks,
      ...(seatbeltError !== undefined ? { seatbeltError } : {}),
    };
  }
  if (platform !== 'linux') {
    return { platform, bwrapPath: null, bwrapWorks: false, netUnshareWorks: false };
  }
  const resolved = spawnSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8', timeout: 5000, env });
  const bwrapPath = resolved.status === 0 ? resolved.stdout.trim() || null : null;
  if (!bwrapPath) {
    return { platform, bwrapPath: null, bwrapWorks: false, netUnshareWorks: false };
  }
  // bubblewrap reaches the child it starts through /proc/<its pid>. Where /proc shows another pid namespace's processes
  // (a container, or `unshare --pid` without a /proc of its own), that number names another process or none: bubblewrap
  // then fails, or fails half-way leaving a process that holds the command's output open, so the command never ends.
  // A trial run cannot rule that out (it depends on which numbers happen to be taken), so such a host has no sandbox.
  const foreignProc = procOfAnotherPidNamespace();
  if (foreignProc !== null) return { platform, bwrapPath, bwrapWorks: false, netUnshareWorks: false, bwrapError: foreignProc };
  // Probe with the argv a real run uses, so a host where its namespaces, tmpfs or
  // binds fail is reported unavailable instead of failing every command later.
  let workspace: string;
  const tempRoot = tmpdir();
  try {
    workspace = mkdtempSync(join(tempRoot, 'gv-bwrap-probe-'));
  } catch (error) {
    // No usable temp directory means the probe cannot run; report that cause rather than throw at startup.
    const why = error instanceof Error ? error.message : String(error);
    return { platform, bwrapPath, bwrapWorks: false, netUnshareWorks: false, probeFault: `the temp folder ${tempRoot} could not be used (${why})` };
  }
  let bwrapWorks = false;
  let netUnshareWorks = false;
  let bwrapError: string | undefined;
  try {
    const attempt = (networkEnabled: boolean): { readonly ok: boolean; readonly said: string } => {
      const [command, ...args] = buildBwrapArgv({ bwrapPath, workspaceDir: workspace, cwd: workspace, writableExtras: [], networkEnabled });
      const run = spawnSync(command!, [...args, '/bin/true'], { timeout: 5000, env, encoding: 'utf8' });
      return { ok: run.status === 0, said: (run.stderr ?? '').trim().split('\n')[0] ?? '' };
    };
    const plain = attempt(true);
    bwrapWorks = plain.ok;
    if (!plain.ok) bwrapError = plain.said;
    netUnshareWorks = attempt(false).ok;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  return { platform, bwrapPath, bwrapWorks, netUnshareWorks, ...(bwrapError !== undefined ? { bwrapError } : {}) };
}
