/** Hands the MCP servers of GoodVibes to an OpenCode server, and takes them away again. */
import { firstChars } from '@goodvibes/contracts';
import { watchReply, type DriverMcpServerSpec } from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { isOpenCodeV2Before } from './user-server.ts';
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
  /** Kept up to date with the servers of GoodVibes that OpenCode did not get to work, and why, by their names in this list. */
  readonly failures?: Map<string, string> | undefined;
}

/** One server as OpenCode lists it: `connected`, `failed`, `disabled` and others. */
interface ServerState {
  readonly status: string;
  readonly error?: string | undefined;
}

const MAX_REASON_CHARS = 300;
const MAX_ANSWER_BYTES = 1024 * 1024;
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

/**
 * OpenCode answers about its servers once it has tried to connect to them, those of its own settings too. That takes
 * as long as they need. It is given up only when OpenCode answers nothing else either.
 */
async function askAboutServers(
  { server, generation }: ServerList,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  { body, signal }: { readonly body?: unknown; readonly signal?: AbortSignal | undefined },
): Promise<Response> {
  const gone = new AbortController();
  const endWatch = watchReply({
    isAtWork: async (limit) => {
      await discardBody(await requestOpenCode(server, 'GET', generation === 'v2' ? '/api/info' : '/global/health', { signal: limit }));
      return true;
    },
    hasBegun: () => true,
    onDone: () => {},
    onSilent: () => { gone.abort(new Error('OpenCode no longer answers.')); },
  });
  try {
    return await requestOpenCode(server, method, path, { body, signal: signal ? AbortSignal.any([signal, gone.signal]) : gone.signal });
  } finally {
    endWatch();
  }
}

function whereToFind({ command, env, url, headers }: DriverMcpServerSpec): Fields {
  return command && command.length > 0
    ? { type: 'local', command, ...(env ? { environment: env } : {}) }
    : { type: 'remote', url, ...(headers ? { headers } : {}), oauth: false };
}

async function addServer(list: ServerList, spec: DriverMcpServerSpec, signal: AbortSignal | undefined): Promise<void> {
  if (list.generation === 'v2') {
    const response = await askAboutServers(list, 'PUT', v2Path(list.directory, spec.id), {
      body: { config: { ...whereToFind(spec), timeout: { execution: NO_CALL_LIMIT_MS } } },
      signal,
    });
    if (!response.ok) throw new Error(await refusalOf(response));
    await discardBody(response);
    return;
  }
  const response = await askAboutServers(list, 'POST', '/mcp', {
    body: { name: spec.id, config: { ...whereToFind(spec), timeout: NO_CALL_LIMIT_MS } },
    signal,
  });
  if (!response.ok) throw new Error(await refusalOf(response));
  const failure = failureIn(stateOf(record(await readBoundedJsonStrict(response, MAX_ANSWER_BYTES, 'OpenCode'))[spec.id]));
  if (failure !== undefined) throw new Error(failure);
}

function stateOf(listed: unknown): ServerState {
  const { status, error } = record(listed);
  return { status: String(status), ...(typeof error === 'string' && error ? { error } : {}) };
}

const failureIn = (state: ServerState | undefined): string | undefined =>
  state?.status === 'failed' ? state.error ?? 'OpenCode could not connect to it' : undefined;

/** `failure` is undefined for a server that works. */
function noteOutcome({ failures }: ServerList, name: string, failure: string | undefined): void {
  if (failure === undefined) failures?.delete(name);
  else failures?.set(name, firstChars(failure.replace(/\s+/g, ' ').trim(), MAX_REASON_CHARS));
}

/**
 * The names of the servers OpenCode took. One it cannot use does not keep the conversation from starting.
 * A server that is in the list under the same name is replaced.
 */
async function addServers(
  list: ServerList,
  servers: readonly DriverMcpServerSpec[],
  signal: AbortSignal | undefined,
): Promise<readonly string[]> {
  const taken = await Promise.all(servers.map(async (spec) => {
    try {
      await addServer(list, spec, signal);
      // OpenCode 2 tries only after it has taken it.
      if (list.generation === 'v1') noteOutcome(list, spec.id, undefined);
      return [spec.id];
    } catch (err) {
      signal?.throwIfAborted();
      const reason = err instanceof Error ? err.message : String(err);
      noteOutcome(list, spec.id, reason);
      console.warn(`[goodvibes] OpenCode did not take the MCP server "${spec.id}": ${reason}`);
      return [];
    }
  }));
  return taken.flat();
}

/** The MCP servers OpenCode has in the folder. */
export async function listServers(list: ServerList, signal?: AbortSignal): Promise<ReadonlyMap<string, ServerState>> {
  const isV2 = list.generation === 'v2';
  const response = await askAboutServers(list, 'GET', isV2 ? `/api/mcp?${inFolder(list.directory)}` : '/mcp', { signal });
  if (!response.ok) throw new Error(`OpenCode did not list its MCP servers (${await refusalOf(response)}).`);
  const answer = record(await readBoundedJsonStrict(response, MAX_ANSWER_BYTES, 'OpenCode'));
  const listed = answer['data'];
  const states: ReadonlyArray<readonly [unknown, unknown]> = isV2
    ? (Array.isArray(listed) ? listed : []).map((entry: unknown) => [record(entry)['name'], record(entry)['status']] as const)
    : Object.entries(answer);
  return new Map(states.map(([name, state]) => [String(name), stateOf(state)]));
}

/** Gives them and waits until OpenCode has tried to connect to each. Those it could not reach are out of its list again. */
export async function giveServers(
  list: ServerList,
  servers: readonly DriverMcpServerSpec[],
  signal?: AbortSignal,
): Promise<{ readonly taken: readonly string[]; readonly unreached: readonly DriverMcpServerSpec[] }> {
  const given = await addServers(list, servers, signal);
  // OpenCode 1 answers once it has tried, OpenCode 2 before that.
  if (list.generation === 'v1') return { taken: given, unreached: servers.filter(({ id }) => !given.includes(id)) };
  if (given.length === 0) return { taken: [], unreached: [] };
  const states = await statesOnceTried(list, given, signal);
  const unreached = servers.filter(({ id }) => states.get(id)?.status === 'failed');
  await Promise.all(unreached.map(({ id }) => removeServer(list, id).catch(() => {})));
  const taken = given.filter((id) => !unreached.some((spec) => spec.id === id));
  await untilOffered(list, taken, signal);
  return { taken, unreached };
}

/** The servers in an OpenCode that GoodVibes started for one conversation. */
export class StartedServers {
  /** Those OpenCode does not have, for the next message to try again. */
  private missing: readonly DriverMcpServerSpec[];
  /** OpenCode has tried to connect to all it was given last. */
  tried: Promise<void> = Promise.resolve();

  constructor(private readonly list: ServerList, servers: readonly DriverMcpServerSpec[]) {
    this.missing = servers;
  }

  /** Before each message. */
  async ensure(): Promise<void> {
    await this.give();
  }

  /** Gives those that are missing. The names of the ones OpenCode took. */
  async give(signal?: AbortSignal): Promise<readonly string[]> {
    const specs = this.missing;
    if (specs.length === 0) return [];
    const given = await addServers(this.list, specs, signal);
    this.missing = this.missing.filter(({ id }) => !given.includes(id));
    await untilOffered(this.list, given, signal);
    if (this.list.generation === 'v2') this.tried = this.noteFailed(specs.filter(({ id }) => given.includes(id)));
    return given;
  }

  /** OpenCode 2 connects only after it has taken them. */
  private async noteFailed(specs: readonly DriverMcpServerSpec[]): Promise<void> {
    const states = await statesOnceTried(this.list, specs.map(({ id }) => id)).catch(() => new Map<string, ServerState>());
    this.missing = [...this.missing, ...specs.filter(({ id }) => states.get(id)?.status === 'failed')];
  }
}

/** The states of all servers, once OpenCode has tried to connect to these. */
async function statesOnceTried(list: ServerList, names: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, ServerState>> {
  let states = await listServers(list, signal);
  while (names.some((name) => states.get(name)?.status === 'pending')) {
    await pause(CONNECTING_CHECK_MS);
    states = await listServers(list, signal);
  }
  for (const name of names) noteOutcome(list, name, failureIn(states.get(name)));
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
