/**
 * connection-status.ts, honest connection state for the mail and calendar
 * capabilities, derived from the daemon's own answer rather than re-decided
 * here.
 *
 * The daemon owns mail (IMAP/SMTP) and calendar (CalDAV/ICS) end to end: the
 * settings resolution, the credential read, the connectors, the confirmation
 * posture (see src/daemon/handlers/email and src/daemon/handlers/calendar).
 * The TUI holds no second copy of any of it. So "is mail connected?" is not a
 * question this file answers from config, it is a question it ASKS, by
 * invoking the cheapest read verb and reading the failure code that comes back:
 *
 *   EMAIL_NOT_CONFIGURED       host/user are missing
 *   EMAIL_CREDENTIALS_MISSING  host/user are set, the password secret is not
 *   CALENDAR_NOT_CONFIGURED    CalDAV url/user are missing
 *   EMAIL_CREDENTIALS_UNREADABLE, CALENDAR_CREDENTIALS_UNREADABLE
 *                              the secret store could not be read: nothing is asked for
 *
 * Those codes are the daemon's, and the next step each one implies is the
 * daemon's requirement, not a guess here. If the daemon changes what it needs,
 * this surface follows, because it never encoded the rule.
 *
 * ## Why the gateway catalog and not the operator HTTP wire
 *
 * Every `email.*` / `calendar.*` descriptor the platform catalogs carries
 * `invokable: false`. On the generic HTTP/WS dispatch path that flag is checked
 * by `validateGatewayInvocation` BEFORE any handler lookup and answered with a
 * flat 400 `NOT_INVOKABLE`, so `platform.operator.invoke('email.inbox.list', …)`
 * cannot reach these verbs no matter what is configured.
 *
 * `GatewayMethodCatalog.invoke()` deliberately does NOT consult that flag, and
 * this product's catalog forwards these verbs to the daemon
 * (`runtime/gateway-daemon-forward.ts`), which owns the handlers. So the
 * catalog is a live route to the daemon's code, the same seam `/review` uses
 * for `checkpoints.*`. A failed probe therefore means the daemon is
 * unreachable or refused the call, not that a local handler is missing.
 *
 * Nothing here reads, holds, or renders a credential. The probe asks for one
 * item and discards it; only presence or absence of a failure reaches the UI.
 */

import type { GatewayMethodCatalog } from '@goodvibes/engine/platform/platform/control-plane';
import { DaemonVerbNotSentError } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-verb-error';

export type ConnectionSurface = 'mail' | 'calendar';

/**
 * What a surface can be.
 *
 * `checking` exists because the probe is real I/O and the settings workspace
 * renders synchronously, a row has to say something true while the answer is
 * in flight, and "checking" is true where "not configured" would be invented.
 */
export type ConnectionState = 'ready' | 'needs-setup' | 'unreachable' | 'checking' | 'unreadable';

export interface ConnectionStatus {
  readonly surface: ConnectionSurface;
  readonly state: ConnectionState;
  /** One line stating what is actually true right now. Never a credential. */
  readonly detail: string;
  /** Concrete next steps. Empty only when the state is `ready`. */
  readonly nextActions: readonly string[];
}

/** Display label for a surface. */
export function connectionSurfaceLabel(surface: ConnectionSurface): string {
  return surface === 'mail' ? 'Mail' : 'Calendar';
}

/** The read verb each surface is probed with, the cheapest read it has. */
export const CONNECTION_PROBE_METHOD = {
  mail: 'email.inbox.list',
  calendar: 'calendar.events.list',
} as const;

/**
 * The setup steps each daemon failure code implies.
 *
 * The `surfaces.*` settings are daemon-owned by prefix (see the platform's
 * `config-ownership`), so `/settings set` on them lands in the daemon's own
 * store and keeps working with this client closed, which is the requirement.
 *
 * The PASSWORDS now have it too, and these steps changed the round the platform
 * gave it to them. A credential is filed in the daemon's tier only when a
 * daemon-owned config path declares it, and the two keys this product's daemon
 * reads, `surfaces.email.password` and `surfaces.calendar.caldavPassword`,
 * were declared in neither `CONFIG_SCHEMA` nor the platform's non-schema
 * daemon-owned path list. `isDaemonOwnedSecretKey()` answered false for both,
 * so a `/secrets set` filed them in THIS client's store where the daemon never
 * looks, and telling anyone to run it would have been handing them a step that
 * silently did nothing. The instruction was the daemon's own environment
 * instead, because that genuinely reached it.
 *
 * The platform release that began serving `email.*` and `calendar.*` declares
 * the whole mail and CalDAV connection as daemon-owned, so both keys answer
 * true now and a write carrying an explicit scope is RELOCATED to the daemon
 * tier rather than filed where it was asked for. `/secrets set` is therefore the
 * step that works, and it is the better one: it needs no restart and no shell
 * access to the machine the daemon runs on. The environment still resolves
 * first, so an operator who already set it there is not broken by this.
 */
const DAEMON_TIER_NOTE =
  'The password reaches the DAEMON: a daemon-owned credential is filed in its tier '
  + 'no matter which surface stores it, so this keeps working with this client closed.';

const SETUP_STEPS: Readonly<Record<string, readonly string[]>> = {
  EMAIL_NOT_CONFIGURED: [
    '/settings set surfaces.email.host imap.example.com',
    '/settings set surfaces.email.user you@example.com',
    `"Store a secret" GOODVIBES_SURFACES_EMAIL_PASSWORD in Permissions and safety, Secrets. ${DAEMON_TIER_NOTE}`,
  ],
  EMAIL_CREDENTIALS_MISSING: [
    `"Store a secret" GOODVIBES_SURFACES_EMAIL_PASSWORD in Permissions and safety, Secrets. ${DAEMON_TIER_NOTE}`,
  ],
  CALENDAR_NOT_CONFIGURED: [
    '/settings set surfaces.calendar.caldavUrl https://example.com/dav/',
    '/settings set surfaces.calendar.caldavUser you@example.com',
    `"Store a secret" GOODVIBES_SURFACES_CALENDAR_CALDAV_PASSWORD in Permissions and safety, Secrets. ${DAEMON_TIER_NOTE}`,
  ],
};

/** Message text off an unknown thrown value, without assuming Error. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Pull the daemon's machine code off a thrown handler error.
 *
 * In-process the throw is the daemon's own `GatewayVerbError`, which carries
 * `code` directly. The structured wire body is also checked so the same
 * derivation keeps working if a surface ever reaches these verbs over HTTP.
 */
export function daemonErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const direct = (error as { readonly code?: unknown }).code;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const body = (error as { readonly body?: unknown }).body;
  if (typeof body === 'object' && body !== null) {
    const bodyCode = (body as { readonly code?: unknown }).code;
    if (typeof bodyCode === 'string' && bodyCode.length > 0) return bodyCode;
  }
  return null;
}

/**
 * Turn a probe outcome into a status. Pure, the caller does the I/O, so every
 * daemon answer is exercised in tests without a daemon.
 *
 * `error === null` means the read verb returned. That is the only evidence
 * that counts as ready: settings resolved, credential read, server reached.
 */
export function describeConnectionProbe(
  surface: ConnectionSurface,
  error: unknown,
): ConnectionStatus {
  const label = connectionSurfaceLabel(surface);

  if (error === null) {
    return {
      surface,
      state: 'ready',
      detail: `${label} is connected: the daemon reached the server and returned a result.`,
      nextActions: [],
    };
  }

  const code = daemonErrorCode(error);
  // The secret store on the daemon's computer could not be read: whatever was given is not missing and is never asked
  // for again; the daemon's words name the cause.
  if (code !== null && code.endsWith('_CREDENTIALS_UNREADABLE')) {
    return {
      surface,
      state: 'unreadable',
      detail: errorText(error),
      nextActions: ['Make the secret store readable on the daemon\'s computer (its key file must be the one the store was written with); nothing needs to be given again.'],
    };
  }
  const steps = code !== null && Object.hasOwn(SETUP_STEPS, code) ? SETUP_STEPS[code] : undefined;
  if (steps !== undefined) {
    return {
      surface,
      state: 'needs-setup',
      detail: `${label} is not set up yet: ${errorText(error)}`,
      nextActions: steps,
    };
  }

  // A missing descriptor is a real answer and a different problem from "not
  // configured". Saying "not set up" here would send the owner off to set
  // config keys that would change nothing.
  if (code === 'METHOD_NOT_FOUND' || code === 'NOT_INVOKABLE') {
    return {
      surface,
      state: 'unreachable',
      detail: `This build does not serve ${CONNECTION_PROBE_METHOD[surface]} (${code}).`,
      nextActions: [`Update to a build whose daemon serves the ${surface} methods.`],
    };
  }

  return {
    surface,
    state: 'unreachable',
    detail: `${label} could not be checked: ${errorText(error)}`,
    nextActions: ['Check that the daemon is running and reachable: System, Health, "See what needs attention"'],
  };
}

/** The status for a surface when the gateway catalog is not wired at all. */
export function unwiredConnectionStatus(surface: ConnectionSurface): ConnectionStatus {
  return {
    surface,
    state: 'unreachable',
    detail: `${connectionSurfaceLabel(surface)} runs through the gateway method catalog, which is not wired into this session.`,
    nextActions: ['Start the full runtime (this surface is unavailable in a reduced harness).'],
  };
}

/** The invocation envelope every read on these surfaces uses. */
export const READ_INVOCATION_CONTEXT = { context: { clientKind: 'tui' as const } };

/**
 * The invocation envelope a confirmation-gated write needs.
 *
 * The daemon's register wrapper demands BOTH `body.confirm === true` and
 * `context.metadata.explicitUserRequest === true`. The second is set only on
 * paths where a person typed the command that performs the write, which is the
 * whole point of the flag, it is never set on a read or on a background
 * refresh.
 */
export const EXPLICIT_WRITE_INVOCATION_CONTEXT = {
  context: { clientKind: 'tui' as const, metadata: { explicitUserRequest: true } },
};

/**
 * A calendar event add carries no idempotency key on the wire, so a retry after
 * a timeout the server had already accepted would add it twice. This remembers,
 * per gateway, which exact adds this process has already attempted, whether or
 * not the attempt reported success, unless the failure proves nothing was
 * written (see {@link failureProvesNothingWritten}). (A mail send carries its
 * own `clientSendId` instead; see mail-runtime.ts.)
 */
const attemptedWrites = new WeakMap<object, Set<string>>();

/**
 * Claims this exact write. Returns the release, to call when the attempt
 * failed in a way that proves nothing was written; null when this exact write
 * was already attempted and `again` is not set.
 */
export function claimIrreversibleWrite(gateway: object, fingerprint: string, again: boolean): (() => void) | null {
  let seen = attemptedWrites.get(gateway);
  if (!seen) {
    seen = new Set();
    attemptedWrites.set(gateway, seen);
  }
  if (seen.has(fingerprint) && !again) return null;
  seen.add(fingerprint);
  const claimed = seen;
  return () => { claimed.delete(fingerprint); };
}

/**
 * True when a failed write certainly did nothing: the call never left this
 * process (no daemon reachable), or the daemon answered with a 4xx refusal
 * (not configured, invalid input, not confirmed, unknown or not-invokable
 * method). A timeout, a dropped connection or a 5xx leaves the outcome
 * unknown, and so does an error with no status: a code alone is no proof, as
 * every engine error carries one inferred from its category.
 */
export function failureProvesNothingWritten(error: unknown): boolean {
  if (error instanceof DaemonVerbNotSentError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const status = (error as { readonly status?: unknown }).status;
  return typeof status === 'number' && status >= 400 && status < 500;
}

/**
 * Probe one surface against the in-process gateway catalog.
 *
 * Asks for a single item, enough to prove the whole path (settings →
 * credential → connector → server) without pulling a mailbox into memory.
 */
export async function probeConnection(
  gateway: GatewayMethodCatalog | undefined,
  surface: ConnectionSurface,
): Promise<ConnectionStatus> {
  if (!gateway) return unwiredConnectionStatus(surface);
  try {
    await gateway.invoke(CONNECTION_PROBE_METHOD[surface], {
      ...READ_INVOCATION_CONTEXT,
      body: { limit: 1 },
    });
    return describeConnectionProbe(surface, null);
  } catch (error) {
    return describeConnectionProbe(surface, error);
  }
}

/** Render one status as transcript lines. Used by `/mail` and `/calendar`. */
export function renderConnectionStatus(status: ConnectionStatus): string {
  const lines = [
    `${connectionSurfaceLabel(status.surface)}: ${status.state === 'unreadable' ? 'the secret store could not be read' : status.state}`,
    `  ${status.detail}`,
  ];
  if (status.nextActions.length > 0) {
    lines.push('  Next:');
    for (const action of status.nextActions) lines.push(`    ${action}`);
  }
  return lines.join('\n');
}
