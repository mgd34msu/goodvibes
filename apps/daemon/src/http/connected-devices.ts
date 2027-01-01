/** What is connected from elsewhere keeps this computer awake for as long as it is. */
import { randomUUID } from 'node:crypto';
import { isPeerPrincipal, type AuthPrincipal } from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';

/** Counts a connection for events of a paired device or a linked computer, and gives what ends the count. */
export function countConnection(
  { live, activeRemotePowerIds }: Pick<DaemonContext, 'live' | 'activeRemotePowerIds'>,
  principal: AuthPrincipal,
): () => void {
  if (principal.kind !== 'device') return () => {};
  const { deviceId } = principal;
  const isLinkedComputer = isPeerPrincipal(principal);
  if (!isLinkedComputer) live.remoteAccessService?.noteSeen(deviceId);
  const name = live.remoteAccessService?.getDevice(deviceId)?.name ?? (isLinkedComputer ? 'a linked computer' : 'one of your devices');
  const id = `${deviceId}_${randomUUID().slice(0, 8)}`;
  const reason = `Connected: ${name}`;
  activeRemotePowerIds.set(id, reason);
  void live.powerManager?.setWorkSignal({ signal: 'activeRemoteSessions', action: 'increment', id, reason }).catch(() => {});
  return () => {
    if (!activeRemotePowerIds.delete(id)) return;
    void live.powerManager?.setWorkSignal({ signal: 'activeRemoteSessions', action: 'decrement', id }).catch(() => {});
  };
}
