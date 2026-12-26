/** The proxies and model servers a person added, from a client. */
import type { Connection, ConnectionCheck, ConnectionInput, ConnectionList, ConnectionTest } from '@goodvibes/contracts/connections';
import type { ProgramRpcCall } from './program-models.ts';

export async function loadConnections(call: ProgramRpcCall): Promise<ConnectionList> {
  return await call('providers.connections.list', {}) as ConnectionList;
}

/** Without a key it is asked with the one the connection has. `signal` stops it. */
export async function checkConnection(call: ProgramRpcCall, question: Omit<ConnectionInput, 'name' | 'models'>, signal: AbortSignal): Promise<ConnectionCheck> {
  return await call('providers.connections.check', { ...question }, { signal, isShown: true }) as ConnectionCheck;
}

/** Answers at once. The server is asked afterwards, and `connectionChanges` counts up when it was. */
export async function saveConnection(call: ProgramRpcCall, input: ConnectionInput): Promise<Connection> {
  return await call('providers.connections.save', { ...input }) as Connection;
}

/** `signal` stops it. */
export async function testConnection(call: ProgramRpcCall, id: string, signal: AbortSignal): Promise<ConnectionTest> {
  return await call('providers.connections.test', { id }, { signal, isShown: true }) as ConnectionTest;
}

export async function removeConnection(call: ProgramRpcCall, id: string): Promise<void> {
  await call('providers.connections.remove', { id });
}
