/**
 * Sandbox result context note formatting and metadata attachment for exec
 * command results.
 */
import { DEFAULT_CONTROL_PLANE_PORT } from '../../config/control-plane-base-url.js';
import type { ExecCommandResult } from './schema.js';
import { hiddenHomePathHint, sandboxHomeView } from './sandbox-home.js';
import type { ExecSandboxPlan } from './sandbox-types.js';

/**
 * Build the standing one-line context note for a run inside the boundary.
 *
 * The note exists because the boundary's world differs from the host's in ways
 * that look identical to fact when you only see the output: a fresh network
 * namespace whose `127.0.0.1` is its own, not the host's; a read-only
 * filesystem outside the workspace; a masked /tmp and $HOME; and narrower
 * device and process visibility. A probe that found no Bluetooth adapter and no
 * daemon on `127.0.0.1:3421` was read as the user's machine lacking both.
 *
 * Naming the isolation is only half of it. A model told the daemon is
 * unreachable and nothing else will keep reaching for it, a second curl, then
 * systemctl, then a port check, because the note ruled out the route it had
 * without naming another. So the note names the tools that DO answer the
 * question from outside the boundary, `goodvibes_context` and
 * `goodvibes_settings`, which is what turns a dead end into a next step.
 *
 * It names the isolation, the way through it, and the one action that changes
 * it, and stops. It is not a lecture and it is not repeated per line, one
 * field, once per result.
 */
export function buildSandboxNote(plan: ExecSandboxPlan): string {
  if (!plan.sandboxed) {
    return `not sandboxed: ${plan.unavailableReason ?? 'no boundary applied'}, this ran directly on the host.`;
  }
  const parts: string[] = ['sandboxed: this ran inside a boundary, not on the host'];
  if (plan.network === 'enabled') {
    parts.push('host network shared (localhost services reachable)');
  } else if (plan.network === 'unknown') {
    parts.push(
      'network isolation requested but unconfirmed on this host, so localhost reachability here is not something to reason from',
    );
  } else if (plan.egressProxy) {
    const injNote = plan.egressProxy.injectionTargets.length > 0
      ? `; host-side secret injection active for ${plan.egressProxy.injectionTargets.join(', ')} (raw credentials never enter the sandbox; use GOODVIBES_EGRESS_GATEWAY for authenticated HTTPS)`
      : '';
    parts.push(
      `separate network namespace with host-side egress proxy restricted to domains [${plan.egressProxy.allowedDomains.join(', ')}] (direct network and host localhost services remain unreachable${injNote})`,
    );
  } else {
    parts.push(
      `separate network namespace, so host localhost services are unreachable from here, the goodvibes daemon on 127.0.0.1:${plan.daemonPort ?? DEFAULT_CONTROL_PLANE_PORT} refuses connections inside the boundary even while it is running on the host, so read daemon and settings state with the built-in goodvibes_context tool (mode "summary" for runtime and daemon state, "config_get" for a setting) and change settings with the built-in goodvibes_settings tool, both of which run outside this boundary, rather than retrying curl or systemctl in here (a command that needs the host network has to be on sandbox.egressAllowlist, and widening that list is the owner's decision, so tell the owner which command needs it)`,
    );
  }
  parts.push(
    `filesystem read-only outside the workspace, /tmp isolated${plan.homeMasked ? ' and $HOME masked except its toolchain installs (read-only) and caches (writable)' : ''}, credential-bearing environment variables removed, and partial device and process visibility`,
  );
  parts.push(
    'absence observed here is not absence on the host, re-check on the host before concluding something is missing',
  );
  if (plan.ignoredSettings?.length) parts.push(`settings file entries not applied: ${plan.ignoredSettings.join('; ')}`);
  return `${parts.join('; ')}.`;
}

/**
 * Attach sandbox metadata to an exec result. Stays quiet (returns the result
 * unchanged) when there is no plan, or when the sandbox is off entirely and the
 * command simply ran unsandboxed, metadata appears only when the sandbox was
 * active OR was requested-but-unavailable (the honest-unavailable receipt).
 */
export function attachSandboxMeta(result: ExecCommandResult, plan: ExecSandboxPlan | null): ExecCommandResult {
  if (!plan) return result;
  if (!plan.sandboxed && !plan.unavailableReason) return result;
  // A failure that names a missing path in the hidden home directory says so, with the setting that shows it.
  const hint = plan.sandboxed && plan.homeDir !== undefined && result.success !== true
    ? hiddenHomePathHint(`${result.stderr}\n${result.stdout}`, plan.homeDir, sandboxHomeView(plan.homeDir), plan.extraShown ?? [])
    : undefined;
  return {
    ...result,
    sandboxed: plan.sandboxed,
    sandbox_boundary: plan.boundary,
    sandbox_note: hint === undefined ? buildSandboxNote(plan) : `${buildSandboxNote(plan)} ${hint}`,
    ...(plan.sandboxed ? { sandbox_network: plan.network } : {}),
    ...(plan.escalationsGranted.length > 0 ? { sandbox_escalations: plan.escalationsGranted } : {}),
  };
}
