/** Hands the MCP servers of GoodVibes to an OpenCode server, and takes them away again. */
import type { DriverMcpServerSpec } from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { isOpenCodeV2Before } from './given-server.ts';
import {
  discardBody,
  encodeSafePathSegment,
  OPENCODE_REQUEST_TIMEOUT_MS,
  pause,
  refusalOf,
  requestOpenCode,
  type OpenCodeGeneration,
  type OpenCodeServer,
} from './session-controls.ts';

type Fields = Readonly<Record<string, unknown>>;

/** OpenCode has a list of MCP servers for each folder it works in. */
export interface ServerList {
  /** For OpenCode 1 its headers name the folder. */
  readonly server: OpenCodeServer;
  readonly generation: OpenCodeGeneration;
  readonly directory: string;
}

const MAX_ANSWER_BYTES = 1024 * 1024;
/** Connecting and reading the list of tools: GoodVibes itself gives a server 30 seconds for each. */
const CONNECT_LIMIT_MS = 60_000;
const CONNECTING_CHECK_MS = 100;
const FIRST_THAT_WAITS_FOR_TOOLS = [2, 2, 6] as const;
/** The versions before it take tools over 100 ms after the last change, and don't say when they have. */
const TAKING_TOOLS_OVER_MS = 150;
/** OpenCode ends a call after its limit and has no word for "never"; this is the longest a timer can run, 24 days. */
const NO_CALL_LIMIT_MS = 2_147_483_647;

/** In a server the user runs, `gv2_tickets` is the server `tickets` of the conversation that has the second place in the folder. */
const PLACE = /^gv([1-9]\d*)_/;

export function placeOf(name: string): number | undefined {
  const [, place] = PLACE.exec(name) ?? [];
  return place === undefined ? undefined : Number(place);
}

/** The name of a server or of its tool as GoodVibes has it. */
export const withoutPlace = (name: string): string => name.replace(PLACE, '');

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

const inFolder = (directory: string): string => new URLSearchParams({ 'location[directory]': directory }).toString();

const v2Path = (directory: string, name: string): string =>
  `/api/experimental/mcp/${encodeSafePathSegment(name, 'MCP server')}?${inFolder(directory)}`;

export function withinConnectLimit(signal?: AbortSignal): AbortSignal {
  const limit = AbortSignal.timeout(CONNECT_LIMIT_MS);
  return signal ? AbortSignal.any([signal, limit]) : limit;
}

function whereToFind({ command, env, url, headers }: DriverMcpServerSpec): Fields {
  return command && command.length > 0
    ? { type: 'local', command, ...(env ? { environment: env } : {}) }
    : { type: 'remote', url, ...(headers ? { headers } : {}), oauth: false };
}

async function addServer({ server, generation, directory }: ServerList, spec: DriverMcpServerSpec, signal: AbortSignal): Promise<void> {
  if (generation === 'v2') {
    const response = await requestOpenCode(server, 'PUT', v2Path(directory, spec.id), {
      body: { config: { ...whereToFind(spec), timeout: { execution: NO_CALL_LIMIT_MS } } },
      signal,
    });
    if (!response.ok) throw new Error(await refusalOf(response));
    await discardBody(response);
    return;
  }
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
 * A server that is in the list under the same name is replaced.
 */
export async function giveSessionServers(
  list: ServerList,
  servers: readonly DriverMcpServerSpec[],
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const until = withinConnectLimit(signal);
  const taken = await Promise.all(servers.map(async (spec) => {
    try {
      await addServer(list, spec, until);
      return [spec.id];
    } catch (err) {
      signal?.throwIfAborted();
      console.warn(`[goodvibes] OpenCode did not take the MCP server "${spec.id}": ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }));
  return taken.flat();
}

/** The MCP servers OpenCode has in the folder, with their state: `connected`, `failed`, `disabled` and others. */
export async function listServers({ server, generation, directory }: ServerList, signal?: AbortSignal): Promise<ReadonlyMap<string, string>> {
  // A folder it has not worked in yet begins with connecting to the user's own servers.
  const response = await requestOpenCode(server, 'GET', generation === 'v2' ? `/api/mcp?${inFolder(directory)}` : '/mcp', { signal: withinConnectLimit(signal) });
  if (!response.ok) throw new Error(`OpenCode did not list its MCP servers (${await refusalOf(response)}).`);
  const answer = record(await readBoundedJsonStrict(response, MAX_ANSWER_BYTES, 'OpenCode MCP servers'));
  const listed = answer['data'];
  const states: ReadonlyArray<readonly [unknown, unknown]> = generation === 'v2'
    ? (Array.isArray(listed) ? listed : []).map((entry: unknown) => [record(entry)['name'], record(entry)['status']] as const)
    : Object.entries(answer);
  return new Map(states.map(([name, state]) => [String(name), String(record(state)['status'])]));
}

/** Gives them and waits until OpenCode has tried to connect to each. Those it could not reach are out of its list again. */
export async function giveServers(
  list: ServerList,
  servers: readonly DriverMcpServerSpec[],
  signal?: AbortSignal,
): Promise<{ readonly taken: readonly string[]; readonly unreached: readonly DriverMcpServerSpec[] }> {
  const given = await giveSessionServers(list, servers, signal);
  // OpenCode 1 answers once it has tried, OpenCode 2 before that.
  if (list.generation === 'v1') return { taken: given, unreached: servers.filter(({ id }) => !given.includes(id)) };
  if (given.length === 0) return { taken: [], unreached: [] };
  const states = await statesOnceTried(list, given, signal);
  const unreached = servers.filter(({ id }) => states.get(id) === 'failed');
  await Promise.all(unreached.map(({ id }) => removeServer(list, id).catch(() => {})));
  const taken = given.filter((id) => !unreached.some((spec) => spec.id === id));
  await untilOffered(list, taken, signal);
  return { taken, unreached };
}

/** The states of all servers, once OpenCode has tried to connect to these. */
async function statesOnceTried(list: ServerList, names: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, string>> {
  const limit = withinConnectLimit(signal);
  let states = await listServers(list, signal);
  while (names.some((name) => states.get(name) === 'pending') && !limit.aborted) {
    await pause(CONNECTING_CHECK_MS);
    states = await listServers(list, signal);
  }
  return states;
}

/** A message to an older OpenCode 2 goes out without the tools of servers that came just before it. This waits until it has them. */
export async function untilOffered(list: ServerList, names: readonly string[], signal?: AbortSignal): Promise<void> {
  if (list.generation !== 'v2' || names.length === 0) return;
  try {
    if (!(await isOpenCodeV2Before(list.server, FIRST_THAT_WAITS_FOR_TOOLS, signal))) return;
    await statesOnceTried(list, names, signal);
    await pause(TAKING_TOOLS_OVER_MS);
  } catch (err) {
    signal?.throwIfAborted();
    console.warn(`[goodvibes] ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** OpenCode 1 can only switch a server off: it stays in the list as one that is not in use, until OpenCode ends. */
export async function removeServer({ server, generation, directory }: ServerList, name: string): Promise<void> {
  // The end of a conversation does not wait for it any longer; what was not removed is tried again with the next one.
  const signal = AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS);
  const response = generation === 'v2'
    ? await requestOpenCode(server, 'DELETE', v2Path(directory, name), { signal })
    : await requestOpenCode(server, 'POST', `/mcp/${encodeSafePathSegment(name, 'MCP server')}/disconnect`, { signal });
  // One it does not have, because it was started again since, is gone as well.
  if (!response.ok && response.status !== 404) throw new Error(await refusalOf(response));
  await discardBody(response);
}
