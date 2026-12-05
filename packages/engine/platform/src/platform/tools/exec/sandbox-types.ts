/**
 * Shared types and pure host-availability decision logic for the per-command
 * exec sandbox boundary (`sandbox.ts`).
 */
import type { CommandNeeds } from '../../runtime/permissions/normalization/index.js';
import type { SecretResolver } from './egress-proxy.js';

/** Operator-facing per-command exec sandbox configuration (`sandbox.*`). */
export interface ExecSandboxConfig {
  /** Master switch. Default false, the sandbox is off unless explicitly enabled. */
  readonly enabled: boolean;
  /**
   * Command base names (e.g. `curl`, `git`, or `*` for all) whose network access
   * is re-enabled inside the boundary as a NAMED escalation. Empty → the sandbox
   * disables network for every command.
   */
  readonly egressAllowlist: readonly string[];
  /**
   * Allowed domain patterns (`api.github.com`, `*.npmjs.org`) reachable through
   * the host-side egress proxy while keeping direct network access off.
   */
  readonly egressDomains?: readonly string[] | undefined;
  /**
   * Host-side secret injection rules (`domain|Header|secretKey` or
   * `domain|Header|prefix|secretKey`) resolved strictly on the host.
   */
  readonly secretInjections?: readonly string[] | undefined;
  /**
   * Absolute paths outside the workspace that are bound writable into the
   * boundary as a NAMED escalation. Empty → only the workspace (and an isolated
   * /tmp) is writable.
   */
  readonly workspaceWritable: readonly string[];
  /**
   * The port the daemon listens on (`controlPlane.port`), named in the
   * isolation note so it matches the refused connection. Absent → the default port.
   */
  readonly daemonPort?: number | undefined;
  /**
   * Hand-edited list entries the settings rule rejected and the sandbox left out,
   * each with the reason, so the result says why a listed command has no network.
   */
  readonly ignoredEntries?: readonly string[] | undefined;
}

/** The honest, host-probed availability of the exec sandbox backend. */
export interface SandboxAvailability {
  readonly available: boolean;
  readonly backend: 'bubblewrap' | 'seatbelt' | 'none';
  /** Resolved `bwrap` path when available on Linux. */
  readonly bwrapPath?: string | undefined;
  /** Resolved `sandbox-exec` path when available on macOS. */
  readonly seatbeltPath?: string | undefined;
  /** Stated reason, a diagnosis when unavailable, a one-line summary when available. */
  readonly reason: string;
  /**
   * Whether network isolation is trustworthy on THIS host (`--unshare-net` on Linux
   * or Seatbelt `(deny network*)` on macOS).
   */
  readonly networkIsolationGuaranteed: boolean;
}

/**
 * The raw host-probe inputs detection reasons over. Kept as plain data so
 * {@link detectSandboxAvailability} is pure and unit-testable; production wires
 * the real probe in `probeSandboxHost`.
 */
export interface SandboxHostProbe {
  /** `process.platform`. */
  readonly platform: string;
  /** Resolved `bwrap` path, or null when not on PATH. */
  readonly bwrapPath: string | null;
  /** A trivial `bwrap --ro-bind / / /bin/true`-style run exited 0. */
  readonly bwrapWorks: boolean;
  /** A trivial `bwrap --unshare-net --ro-bind / / /bin/true`-style run exited 0. */
  readonly netUnshareWorks: boolean;
  /** Resolved macOS `sandbox-exec` path, or null when absent. */
  readonly seatbeltPath?: string | null | undefined;
  /** A trivial `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` exited 0. */
  readonly seatbeltWorks?: boolean | undefined;
  /** First line of stderr when `sandbox-exec` probe failed. */
  readonly seatbeltError?: string | undefined;
  /** Why the probe could not run at all (no usable temp folder), when that is the cause. */
  readonly probeFault?: string | undefined;
  /** What bubblewrap printed when the trivial run failed (its first line). */
  readonly bwrapError?: string | undefined;
}

/** Where the boundary sits on network access for a given command. */
export type SandboxNetworkState = 'disabled' | 'enabled' | 'unknown';

/** Active host-side egress proxy attached to one sandboxed command plan. */
export interface ActiveSandboxEgressProxy {
  readonly mode: 'unix' | 'tcp';
  readonly port?: number | undefined;
  readonly authToken?: string | undefined;
  readonly socketDir?: string | undefined;
  readonly allowedDomains: readonly string[];
  readonly injectionTargets: readonly string[];
  /** Command wrapper prefix inside Linux `--unshare-net` (e.g. `['/usr/bin/python3', '-I', '/run/gv-egress/bridge.py', '--']`). */
  readonly bridgeArgv: readonly string[];
  readonly close: () => Promise<void>;
}

/** The resolved per-command plan the exec runtime acts on. */
export interface ExecSandboxPlan {
  /** True when the command will actually run inside an OS sandbox boundary. */
  readonly sandboxed: boolean;
  /** The OS sandbox backend that built this plan (`'none'` when not sandboxed). */
  readonly backend?: 'bubblewrap' | 'seatbelt' | 'none' | undefined;
  /** argv to prepend to `['/bin/sh','-c',cmd]`; empty when not sandboxed. */
  readonly argvPrefix: string[];
  /** One-line human summary of the boundary (or why there is none). */
  readonly boundary: string;
  /** Network posture for this command inside the boundary. */
  readonly network: SandboxNetworkState;
  /** True when network was opened via intentional Classic-mode egress allowlist fallback. */
  readonly classicNetworkFallback?: boolean | undefined;
  /** Named host-access grants applied to this run (network, writable extras). */
  readonly escalationsGranted: string[];
  /**
   * Whether $HOME was masked with a tmpfs for this run. Recorded so the context
   * note claims the mask only when it actually applied, a note that overstates
   * the boundary is the same defect as one that hides it.
   *
   * Optional so adding it does not break a consumer that builds a plan itself;
   * absent is read as "not masked", which is the claim-nothing default.
   */
  readonly homeMasked?: boolean | undefined;
  /** The home directory masked, and the extra paths shown (sandbox.workspaceWritable), for the missing-path hint. */
  readonly homeDir?: string | undefined;
  readonly extraShown?: readonly string[] | undefined;
  /** The daemon port the context note names; absent → the default port. */
  readonly daemonPort?: number | undefined;
  /** Present when the sandbox was requested but the host cannot provide it. */
  readonly unavailableReason?: string | undefined;
  /** Sandbox list entries ignored for this run, each with the reason (see ExecSandboxConfig.ignoredEntries). */
  readonly ignoredSettings?: readonly string[] | undefined;
  /** Per-command private temp directory created for Seatbelt runs (passed as TMPDIR and cleaned up after exit). */
  readonly privateTmpDir?: string | undefined;
  /** Active per-command host egress proxy handle (torn down after command exit). */
  readonly egressProxy?: ActiveSandboxEgressProxy | undefined;
}

/** Inputs to `resolveExecSandboxPlan`. */
export interface ResolveSandboxPlanInput {
  readonly config: ExecSandboxConfig;
  readonly availability: SandboxAvailability;
  /** Whether the exec-sandbox capability gate is on (sandbox.enabled). */
  readonly featureEnabled: boolean;
  readonly command: string;
  readonly workspaceDir: string;
  readonly cwd: string;
  readonly homeDir?: string | undefined;
  /** Optional per-command private temp directory for macOS Seatbelt containment. */
  readonly privateTmpDir?: string | undefined;
  /** Optional host-side egress proxy already started for this command. */
  readonly egressProxy?: ActiveSandboxEgressProxy | undefined;
  /** What host access the command needs, read by Jev (readCommandNeeds). */
  readonly needs: CommandNeeds;
  /**
   * The command runs for a turn on someone else's input (security/turn-input-party.ts): the workspace is bound read-only,
   * none of the owner's `sandbox.workspaceWritable` extras is bound, and the home's caches are read-only. Only /tmp (a
   * private tmpfs) takes its writes, so it writes no file anyone keeps (tools/exec/containment.ts).
   */
  readonly readOnly?: boolean | undefined;
}

/** A host-owned, exact-plan admission; never an instruction to widen containment. */
export interface SandboxEscalationRequest {
  readonly command: string;
  readonly escalations: readonly string[];
  readonly boundary: string;
  readonly policyReasons: readonly string[];
  readonly workingDirectory?: string | undefined;
  readonly plan?: Readonly<ExecSandboxPlan> | undefined;
}

export interface SandboxEscalationExecution {
  readonly signal?: AbortSignal | undefined;
  readonly assertCurrent: () => void;
}

export interface SandboxEscalationPermit {
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly claim: () => void;
  readonly close: () => void;
}

export type SandboxEscalationHandler = (
  input: SandboxEscalationRequest,
  execution?: SandboxEscalationExecution,
) => Promise<boolean | SandboxEscalationPermit>;

/**
 * The resolved sandbox context the exec runtime threads per call: the config,
 * the host availability, and whether the graduation-gated flag is on. Null on a
 * createExecTool with no sandbox wiring, then every command runs the unchanged
 * non-sandboxed path.
 */
export interface ExecSandboxRuntime {
  readonly config: ExecSandboxConfig;
  readonly availability: SandboxAvailability;
  readonly featureEnabled: boolean;
  readonly homeDir?: string | undefined;
  /**
   * Invoked each time a command actually runs inside the boundary. Wired at
   * the composition root to the announce-once containment receipt ("commands
   * now run contained; escalations will ask"), the announcer keeps the
   * once-semantics, this seam just reports the runs.
   */
  readonly onSandboxedRun?: (() => void) | undefined;
  /**
   * Broker a sandbox host-access escalation ask (network, host-privilege
   * escalation) through the approval broker before the command runs. Wired at
   * the composition root to the sandbox-escalation seam.
   */
  readonly requestEscalation?: SandboxEscalationHandler | undefined;
  /** Host-side secret resolver backing `sandbox.secretInjections` on the egress proxy. */
  readonly resolveSecret?: SecretResolver | undefined;
}

/**
 * Decide availability from a host probe. Pure. Linux uses bubblewrap (`bwrap`),
 * macOS uses Seatbelt (`sandbox-exec`), and Windows stays WSL-only (reported
 * unavailable natively). Never fakes a boundary.
 */
export function detectSandboxAvailability(probe: SandboxHostProbe): SandboxAvailability {
  if (probe.platform === 'darwin') {
    const seatbeltPath = probe.seatbeltPath ?? null;
    if (!seatbeltPath) {
      return {
        available: false,
        backend: 'none',
        reason: 'per-command exec sandbox unavailable: macOS sandbox-exec was not found',
        networkIsolationGuaranteed: false,
      };
    }
    if (probe.seatbeltWorks !== true) {
      const cause = probe.seatbeltError !== undefined && probe.seatbeltError !== ''
        ? `a trivial Seatbelt probe failed: ${probe.seatbeltError}`
        : 'a trivial Seatbelt probe failed';
      return {
        available: false,
        backend: 'none',
        seatbeltPath,
        reason: `per-command exec sandbox unavailable: macOS sandbox-exec is present (${seatbeltPath}) but ${cause}`,
        networkIsolationGuaranteed: false,
      };
    }
    return {
      available: true,
      backend: 'seatbelt',
      seatbeltPath,
      reason: `macOS Seatbelt sandbox available (${seatbeltPath}); filesystem and network denial confirmed`,
      networkIsolationGuaranteed: true,
    };
  }
  if (probe.platform !== 'linux') {
    return {
      available: false,
      backend: 'none',
      reason:
        `per-command exec sandbox unavailable: native ${probe.platform} has no supported process boundary ` +
        `(Linux uses bubblewrap, macOS uses Seatbelt, Windows is supported via WSL 2)`,
      networkIsolationGuaranteed: false,
    };
  }
  if (!probe.bwrapPath) {
    return {
      available: false,
      backend: 'none',
      reason: 'per-command exec sandbox unavailable: bubblewrap (bwrap) was not found on PATH',
      networkIsolationGuaranteed: false,
    };
  }
  if (!probe.bwrapWorks) {
    // The cause found is reported: a probe that never ran, or what bubblewrap said; a guess only when it said nothing.
    const cause = probe.probeFault !== undefined
      ? `its trivial probe could not run: ${probe.probeFault}`
      : probe.bwrapError !== undefined && probe.bwrapError !== ''
        ? `a trivial sandbox probe failed: ${probe.bwrapError}`
        : 'a trivial sandbox probe failed without saying why, unprivileged user namespaces are likely disabled on this host';
    return {
      available: false,
      backend: 'none',
      bwrapPath: probe.bwrapPath,
      reason: `per-command exec sandbox unavailable: bubblewrap is installed (${probe.bwrapPath}) but ${cause}`,
      networkIsolationGuaranteed: false,
    };
  }
  if (!probe.netUnshareWorks) {
    return {
      available: false,
      backend: 'none',
      bwrapPath: probe.bwrapPath,
      reason:
        `per-command exec sandbox unavailable: bubblewrap works (${probe.bwrapPath}) but cannot create a network namespace ` +
        `(--unshare-net failed), which every sandboxed command needs; the host may lack CAP_NET_ADMIN`,
      networkIsolationGuaranteed: false,
    };
  }
  return {
    available: true,
    backend: 'bubblewrap',
    bwrapPath: probe.bwrapPath,
    reason: `bubblewrap sandbox available (${probe.bwrapPath}); network isolation confirmed`,
    networkIsolationGuaranteed: true,
  };
}
