/** Which calls from another place have to be confirmed with a passkey, where the settings ask for one. */
import { toPrincipalKey, type AuthPrincipal } from './auth-principals.ts';
import type { DaemonLiveServices } from './daemon-context.ts';
import { RPC_AUTH_POLICY_MAP } from './rpc-auth-policy.ts';

export interface CallFromElsewhere {
  readonly method: string;
  readonly riskClass: string;
  readonly params: unknown;
  /** Whose passkeys count for it, as `passkeyHolder` says. */
  readonly holder: string;
}

/** Passkeys belong to the owner or to one device. What GoodVibes does by itself is the owner's. */
export function passkeyHolder(principal: AuthPrincipal | undefined): string {
  if (principal === undefined || principal.kind === 'owner') return 'owner';
  return principal.kind === 'device' ? principal.deviceId : toPrincipalKey(principal);
}

/**
 * Everything but reading asks. In the daemon's own table `never` stands for what is only a part of something that asks
 * itself. What a module or a plugin says of its own calls takes no passkey away.
 */
export function needsPasskey({ method, riskClass, params, holder }: CallFromElsewhere, live: Pick<DaemonLiveServices, 'recordings'>): boolean {
  if (riskClass === 'read') return false;
  const policy = Object.prototype.hasOwnProperty.call(RPC_AUTH_POLICY_MAP, method) ? RPC_AUTH_POLICY_MAP[method] : undefined;
  if (policy?.stepUp !== 'never') return true;
  if (!method.startsWith('voice.recordings.')) return false;
  // The dictation of another device is no part of what this one has asked for
  const id = params && typeof params === 'object' && 'recordingId' in params ? params.recordingId : undefined;
  return typeof id !== 'string' || live.recordings?.isFree(id, holder) !== true;
}
