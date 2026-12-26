/**
 * MCP servers that were removed while calls ran at them. Nothing new goes there any more, and only the lists still show
 * them. What was stored for one is deleted when those calls have ended, or when the service starts the next time.
 */
import type { EventSink } from '@goodvibes/kernel';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import { mcpOAuthSecretKey } from '@goodvibes/tools-core';

export interface LeavingMcpServer {
  readonly id: string;
  readonly transport: string;
  readonly command_json: string | null;
  readonly url: string | null;
  /** The folder of the only project it was for; empty when it was for every project. */
  readonly project: string;
}

/** Deletes the key, the variables and the sign-in of a server; whether there were any. */
export function deleteMcpServerSecrets(secrets: EncryptedSecretsStore, id: string): boolean {
  return [`mcp.${id}.headers`, `mcp.${id}.env`, mcpOAuthSecretKey(id)].map((key) => secrets.delete(key)).includes(true);
}

/** Takes a server out of the saved ones, but keeps what was stored for it. `false` when it wasn't saved. */
export function keepUntilCallsHaveEnded({ db }: EventSink, id: string): boolean {
  return db.transaction(() => {
    const isSaved = db.query(`
      INSERT OR REPLACE INTO daemon_leaving_mcp_servers (id, transport, command_json, url, project)
      SELECT id, transport, command_json, url, project FROM mcp_servers WHERE id = ?
    `).run(id).changes > 0;
    db.query('DELETE FROM mcp_servers WHERE id = ?').run(id);
    return isSaved;
  })();
}

export function leavingMcpServers({ db }: EventSink): readonly LeavingMcpServer[] {
  return db.query<LeavingMcpServer, []>('SELECT id, transport, command_json, url, project FROM daemon_leaving_mcp_servers').all();
}

/** Does nothing unless the server is still leaving: another one may have its name by now. */
export function forgetLeavingMcpServer({ sink, secrets }: { readonly sink: EventSink; readonly secrets: EncryptedSecretsStore }, id: string): void {
  if (sink.isClosed() || !leavingMcpServers(sink).some((server) => server.id === id)) return;
  deleteMcpServerSecrets(secrets, id);
  sink.db.query('DELETE FROM daemon_leaving_mcp_servers WHERE id = ?').run(id);
}
