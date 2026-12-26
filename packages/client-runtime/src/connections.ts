/** The proxies and model servers a person added, from a client. */
import type { ConnectionCheck, ConnectionInput, ConnectionList, ConnectionTest, SavedConnection } from '@goodvibes/contracts/connections';
import type { ProgramRpcCall } from './program-models.ts';

export async function loadConnections(call: ProgramRpcCall): Promise<ConnectionList> {
  return await call('providers.connections.list', {}) as ConnectionList;
}

/** Without a key it is asked with the one the connection has. */
export async function checkConnection(call: ProgramRpcCall, question: Omit<ConnectionInput, 'name' | 'models'>): Promise<ConnectionCheck> {
  return await call('providers.connections.check', { ...question }) as ConnectionCheck;
}

export async function saveConnection(call: ProgramRpcCall, input: ConnectionInput): Promise<SavedConnection> {
  return await call('providers.connections.save', { ...input }) as SavedConnection;
}

export async function testConnection(call: ProgramRpcCall, id: string): Promise<ConnectionTest> {
  return await call('providers.connections.test', { id }) as ConnectionTest;
}

export async function removeConnection(call: ProgramRpcCall, id: string): Promise<void> {
  await call('providers.connections.remove', { id });
}
