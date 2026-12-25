/** Hands the MCP servers of GoodVibes to an OpenCode server that was started for one session. */
import type { DriverMcpServerSpec } from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import {
  discardBody,
  encodeSafePathSegment,
  refusalOf,
  requestOpenCode,
  type OpenCodeGeneration,
  type OpenCodeServer,
} from './session-controls.ts';

type Fields = Readonly<Record<string, unknown>>;

const MAX_ANSWER_BYTES = 1024 * 1024;
/** Connecting and reading the list of tools: GoodVibes itself gives a server 30 seconds for each. */
const CONNECT_LIMIT_MS = 60_000;
/** OpenCode ends a call after its limit and has no word for "never"; this is the longest a timer can run, 24 days. */
const NO_CALL_LIMIT_MS = 2_147_483_647;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

function whereToFind({ command, env, url, headers }: DriverMcpServerSpec): Fields {
  return command && command.length > 0
    ? { type: 'local', command, ...(env ? { environment: env } : {}) }
    : { type: 'remote', url, ...(headers ? { headers } : {}), oauth: false };
}

async function addServer(
  server: OpenCodeServer,
  generation: OpenCodeGeneration,
  directory: string,
  spec: DriverMcpServerSpec,
  signal: AbortSignal,
): Promise<void> {
  if (generation === 'v2') {
    const where = new URLSearchParams({ 'location[directory]': directory }).toString();
    const response = await requestOpenCode(server, 'PUT', `/api/experimental/mcp/${encodeSafePathSegment(spec.id, 'MCP server')}?${where}`, {
      body: { config: { ...whereToFind(spec), timeout: { execution: NO_CALL_LIMIT_MS } } },
      signal,
    });
    if (!response.ok) throw new Error(await refusalOf(response));
    await discardBody(response);
    return;
  }
  // The folder is in the headers of every request to OpenCode 1.
  const response = await requestOpenCode(server, 'POST', '/mcp', {
    body: { name: spec.id, config: { ...whereToFind(spec), timeout: NO_CALL_LIMIT_MS } },
    signal,
  });
  if (!response.ok) throw new Error(await refusalOf(response));
  const status = record(record(await readBoundedJsonStrict(response, MAX_ANSWER_BYTES, 'OpenCode MCP servers'))[spec.id]);
  if (status['status'] === 'failed') throw new Error(typeof status['error'] === 'string' ? status['error'] : 'no connection');
}

/**
 * The names of the servers OpenCode took. One it cannot use does not keep the conversation from starting.
 * A server of the user's own OpenCode settings that has the same name is replaced for this session.
 */
export async function giveSessionServers(
  server: OpenCodeServer,
  { generation, directory, servers, signal }: {
    readonly generation: OpenCodeGeneration;
    readonly directory: string;
    readonly servers: readonly DriverMcpServerSpec[];
    readonly signal?: AbortSignal | undefined;
  },
): Promise<readonly string[]> {
  const limit = AbortSignal.timeout(CONNECT_LIMIT_MS);
  const until = signal ? AbortSignal.any([signal, limit]) : limit;
  const taken = await Promise.all(servers.map(async (spec) => {
    try {
      await addServer(server, generation, directory, spec, until);
      return [spec.id];
    } catch (err) {
      signal?.throwIfAborted();
      console.warn(`[goodvibes] OpenCode did not take the MCP server "${spec.id}": ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }));
  return taken.flat();
}
