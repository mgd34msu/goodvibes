import type { TurnInputParty } from '@goodvibes/policy';

/**
 * ACP Connection Party propagation lifted from `main@0793f5bee:platform/acp/connection-party.ts`:
 * Ensures non-owner callers launching `goodvibes acp` tighten the child process to read-only.
 */

export const ACP_STARTED_FOR_ENV = 'GOODVIBES_ACP_STARTED_FOR';
const MAX_PARTY_WHO_CHARS = 200;

function sanitizePartyLabel(raw: string): string {
  // Printable ASCII only, trimmed, capped at 200 chars
  return raw.replace(/[^\x20-\x7E]/g, '').trim().slice(0, MAX_PARTY_WHO_CHARS);
}

/** Inspect process environment (case-insensitively) to determine whether this ACP host was started for a non-owner party. */
export function acpConnectionParty(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TurnInputParty {
  let raw = env[ACP_STARTED_FOR_ENV];
  if (typeof raw !== 'string') {
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === ACP_STARTED_FOR_ENV && typeof v === 'string') {
        raw = v;
        break;
      }
    }
  }
  if (typeof raw !== 'string') return { party: 'owner' };
  const cleaned = sanitizePartyLabel(raw);
  return { party: 'other', who: cleaned || 'a caller the daemon started this agent for' };
}

/**
 * Inject `GOODVIBES_ACP_STARTED_FOR` when spawning a nested ACP agent for a non-owner party
 * so the child can only tighten permissions (never escalate back to `'owner'`).
 */
export function acpChildEnvironment(
  party: TurnInputParty,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) out[k] = v;
  }
  if (party.party === 'other') {
    for (const existing of Object.keys(out)) {
      if (existing.toUpperCase() === ACP_STARTED_FOR_ENV) {
        delete out[existing];
      }
    }
    const label = sanitizePartyLabel(party.who ?? 'external');
    out[ACP_STARTED_FOR_ENV] = label || 'external';
  }
  return out;
}
