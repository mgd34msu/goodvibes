/**
 * The connected host's setup state, from one bounded probe.
 *
 * The setup view is built synchronously, and a synchronous build cannot tell
 * whether the host answers or whether this Agent's credential is accepted. So
 * the Agent starts one probe of the host's `/status` route at start, after the
 * first frame (interactive.ts; the route needs the `read:control-plane` scope,
 * so an answer proves both the host and the credential), keeps the answer for
 * the session with the time it was taken, and the checklist reads it from here.
 * Until the first answer the two host steps say "checking". The daemon
 * connection coming back takes a new reading. A reading is held per host
 * address and credential file, the two facts it is about.
 *
 * With no credential there is nothing to send to `/status`, so one request to
 * the host's public auth route says whether a host is there at all.
 *
 * Cost: one request with a 3 s deadline at start, for a host on this computer
 * or another, and one each time the daemon connection comes back; nothing per
 * repaint, nothing on a timer.
 */
import type { CommandContext } from './command-registry.ts';
import { readConnectedHostMethod, resolveConnectedHostConnection } from './connected-host-routes.ts';
import {
  invalidateAgentSetupPreflightCache,
  peekConnectedHostKnowledgeProbe,
  seedConnectedHostPreflightProbe,
} from '@goodvibes/engine/terminal-shell/agent-setup-preflight';

const HOST_PROBE_DEADLINE_MS = 3_000;

export type ConnectedHostSetupReading =
  | { readonly state: 'checking' }
  | {
    readonly state: 'checked';
    readonly checkedAt: number;
    /** The host answered (any HTTP answer, including a refusal of the credential). */
    readonly reachable: boolean;
    /**
     * The host accepted this Agent's credential for a scoped read (true), refused
     * it (false), or answered with something that does not decide it (null: a
     * version mismatch, a server error, a cancelled read).
     */
    readonly credentialAccepted: boolean | null;
    /** A credential file exists for this host. */
    readonly credentialPresent: boolean;
    readonly detail: string;
  };

interface HeldReading {
  reading?: CheckedReading;
  pending?: Promise<CheckedReading> | undefined;
}

/** One reading per host address and credential file for the life of the process. */
const readings = new Map<string, HeldReading>();

function readingKey(baseUrl: string, credentialPath: string): string {
  return `${baseUrl}\u0000${credentialPath}`;
}

/** The held reading for a host and credential file; `checking` when none has been taken yet. */
export function connectedHostSetupReading(baseUrl: string, credentialPath: string): ConnectedHostSetupReading {
  return readings.get(readingKey(baseUrl, credentialPath))?.reading ?? { state: 'checking' };
}

/**
 * Take a reading of the connected host unless one is held (or `force`). Never
 * throws: every failure is a reading that says what happened.
 */
export function checkConnectedHostSetup(
  context: CommandContext,
  options: { readonly force?: boolean; readonly freshMs?: number } = {},
): Promise<Extract<ConnectedHostSetupReading, { state: 'checked' }>> {
  const connection = resolveConnectedHostConnection(context);
  const key = readingKey(connection.baseUrl, connection.tokenPath);
  const held = readings.get(key) ?? {};
  readings.set(key, held);
  if (options.force === true) {
    invalidateAgentSetupPreflightCache();
  }
  if (held.pending) return held.pending;
  const fresh = held.reading !== undefined && (options.freshMs === undefined || Date.now() - held.reading.checkedAt <= options.freshMs);
  if (held.reading && fresh && options.force !== true) return Promise.resolve(held.reading);

  // Deduplicate with the unified setup preflight probe when a fresh observation already exists.
  const homeDirectory = context.workspace?.shellPaths?.homeDirectory ?? context.platform.configManager.getHomeDirectory?.();
  if (options.force !== true && homeDirectory) {
    const shared = peekConnectedHostKnowledgeProbe({
      configManager: context.platform.configManager,
      homeDirectory,
      freshMs: options.freshMs,
    });
    if (shared && shared.baseUrl === connection.baseUrl) {
      const reused: CheckedReading = {
        state: 'checked',
        checkedAt: shared.checkedAt,
        reachable: shared.reachable,
        credentialAccepted: !shared.reachable
          ? (shared.operatorToken.present ? null : false)
          : !shared.operatorToken.present || shared.statusCode === 401 || shared.statusCode === 403
            ? false
            : shared.statusCode !== null && shared.statusCode >= 200 && shared.statusCode < 300
              ? true
              : null,
        credentialPresent: shared.operatorToken.present,
        detail: !shared.reachable
          ? `No connected host answered at ${shared.baseUrl}; the Agent works on its own without one.`
          : !shared.operatorToken.present
            ? `A host answers at ${shared.baseUrl}, and this Agent holds no credential for it.`
            : shared.statusCode === 401 || shared.statusCode === 403
              ? `The host at ${shared.baseUrl} refused this Agent's credential (${shared.error ?? `HTTP ${shared.statusCode}`}).`
              : `The host at ${shared.baseUrl} answered and accepted this Agent's credential.`,
      };
      held.reading = reused;
      return Promise.resolve(reused);
    }
  }

  const credentialPresent = Boolean(connection.token);
  const pending = (credentialPresent ? probeWithCredential(context, connection.baseUrl) : probeWithoutCredential(connection.baseUrl))
    .then((reading) => {
      held.reading = reading;
      // Seed the unified preflight cache for unreachable / unauthenticated outcomes (where
      // Agent Knowledge is not probed anyway) so opening /setup immediately after startup
      // avoids a second connect timeout against the same host.
      if (!reading.reachable || reading.credentialAccepted === false) {
        seedConnectedHostPreflightProbe(
          { baseUrl: connection.baseUrl, tokenPath: connection.tokenPath, tokenPresent: credentialPresent },
          {
            baseUrl: connection.baseUrl,
            statusCode: reading.reachable ? (credentialPresent ? 401 : 200) : null,
            reachable: reading.reachable,
            compatible: false,
            operatorToken: { present: credentialPresent, path: connection.tokenPath, source: null },
            agentKnowledge: {
              route: '/api/goodvibes-agent/knowledge/status',
              ready: false,
              kind: reading.reachable ? 'auth_required' : 'connected_host_unavailable',
              statusCode: null,
              probed: false,
            },
            error: reading.reachable ? null : reading.detail,
            checkedAt: reading.checkedAt,
          },
        );
      }
      return reading;
    }).finally(() => {
      held.pending = undefined;
    });
  held.pending = pending;
  return pending;
}

type CheckedReading = Extract<ConnectedHostSetupReading, { state: 'checked' }>;

/** With no credential there is nothing to send to `/status`; the public auth route says whether a host is there at all. */
async function probeWithoutCredential(baseUrl: string): Promise<CheckedReading> {
  const checkedAt = Date.now();
  try {
    await fetch(`${baseUrl}/api/control-plane/auth`, { redirect: 'error', signal: AbortSignal.timeout(HOST_PROBE_DEADLINE_MS) });
    return { state: 'checked', checkedAt, reachable: true, credentialAccepted: false, credentialPresent: false, detail: `A host answers at ${baseUrl}, and this Agent holds no credential for it.` };
  } catch {
    return { state: 'checked', checkedAt, reachable: false, credentialAccepted: false, credentialPresent: false, detail: `No connected host answered at ${baseUrl}; the Agent works on its own without one.` };
  }
}

function probeWithCredential(context: CommandContext, baseUrl: string): Promise<CheckedReading> {
  return readConnectedHostMethod(context, 'control.status', {}, { timeoutMs: HOST_PROBE_DEADLINE_MS }).then((result): CheckedReading => {
    const checkedAt = Date.now();
    if (result.ok) {
      return { state: 'checked', checkedAt, reachable: true, credentialAccepted: true, credentialPresent: true, detail: `The host at ${baseUrl} answered and accepted this Agent's credential.` };
    }
    if (result.kind === 'auth_required') {
      return { state: 'checked', checkedAt, reachable: true, credentialAccepted: false, credentialPresent: true, detail: `The host at ${baseUrl} refused this Agent's credential (${result.message}).` };
    }
    // Only an answer or a refusal of the credential decides it. Nothing answering at
    // the address (or something other than a GoodVibes host answering) is unreachable;
    // any other failure is a host that answered without deciding the credential.
    return {
      state: 'checked',
      checkedAt,
      reachable: result.kind !== 'connected_host_unavailable' && result.kind !== 'connected_host_route_unavailable',
      credentialAccepted: null,
      credentialPresent: true,
      detail: `The host at ${baseUrl} did not answer the status read: ${result.message}.`,
    };
  });
}
