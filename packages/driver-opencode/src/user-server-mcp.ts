/**
 * The MCP servers of GoodVibes in an OpenCode server that the user runs. That server has one list for all
 * conversations in a folder, the user's own included. So each conversation of GoodVibes puts its servers there
 * under names of its own, is kept out of what the others brought, and takes its own away when it closes.
 */
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { doneOrAborted, type DriverMcpServerSpec } from '@goodvibes/driver-core';
import { lookUpName, writeFileAtomic } from '@goodvibes/sandbox';
import { attachableName } from './mcp-bridge-v2.ts';
import { BroughtServers } from './mcp-bridge.ts';
import { removeTerminal, type TerminalRecord } from './remote-mcp-gateway.ts';
import { checkGivenServer, givenServerBase, openCodeAuthorization, type GivenOpenCodeServer } from './user-server.ts';
import {
  discardBody,
  encodeOpenCodeDirectoryHeader,
  encodeSafePathSegment,
  refusalOf,
  requestOpenCode,
  type OpenCodeGeneration,
  type OpenCodePermissionRule,
  type OpenCodePolicy,
  type OpenCodeServer,
} from './session-controls.ts';
import { giveServers, listServers, placeOf, removeServer, type ServerList } from './session-servers.ts';
import { openCodeV2Rules, type OpenCodeV2Rule } from './v2.ts';

/** A conversation with a server on another computer has a place of five digits, always the same. */
const FAR_PLACES = [10_000, 99_999] as const;
const FAR_DIGITS = 5;
const ANY_FAR_PLACE = '?'.repeat(FAR_DIGITS);

const toolsOf = (place: number | string): string => `gv${place}_*`;

function inPlace(servers: readonly DriverMcpServerSpec[], place: number): readonly DriverMcpServerSpec[] {
  const names = new Set<string>();
  return servers.map((spec) => {
    const plain = `gv${place}_${attachableName(spec.id)}`;
    let id = plain;
    for (let more = 2; names.has(id); more += 1) id = `${plain}-${more}`;
    names.add(id);
    return { ...spec, id };
  });
}

/** Whether OpenCode can reach what only programs of this computer can. */
export async function runsOnThisComputer(address: string): Promise<boolean> {
  const host = new URL(address).hostname.replace(/^\[|\]$/g, '');
  const own = new Set(Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map((entry) => entry.address)));
  const found = await lookUpName(host).catch(() => []);
  return found.some((entry) => own.has(entry.address) || /^(?:127\.|::1$|0\.0\.0\.0$|::$)/.test(entry.address));
}

// ---------------------------------------------------------------------------
// What stands in the user's server
// ---------------------------------------------------------------------------

interface Entry {
  readonly base: string;
  readonly directory: string;
  /** Of the server, or the id of a terminal. */
  readonly name: string;
  readonly isTerminal?: true;
}

const keyOf = ({ base, directory, name }: Entry): string => JSON.stringify([base, directory, name]);

const terminalOf = ({ server, directory }: ServerList, name: string): Entry => ({ base: server.baseClean, directory, name, isTerminal: true });

function readEntries(path: string): readonly Entry[] {
  try {
    const kept: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return (Array.isArray(kept) ? kept : []).flatMap((entry: Partial<Entry> | null) => {
      const { base, directory, name, isTerminal } = entry ?? {};
      return typeof base === 'string' && typeof directory === 'string' && typeof name === 'string'
        ? [{ base, directory, name, ...(isTerminal === true ? { isTerminal } : {}) }]
        : [];
    });
  } catch {
    return [];
  }
}

/** All that was put there and not taken away yet, on disk for the case that GoodVibes ends without doing so. */
class PutThere {
  readonly terminals: TerminalRecord = {
    note: (list, id) => { this.add([terminalOf(list, id)]); },
    remove: (list, id) => this.remove(list, terminalOf(list, id)),
  };
  private readonly entries: Map<string, Entry>;
  private readonly inUse = new Set<string>();
  private clearing: Promise<void> | undefined;

  constructor(private readonly path: string | undefined) {
    this.entries = new Map((path === undefined ? [] : readEntries(path)).map((entry) => [keyOf(entry), entry]));
  }

  add(entries: readonly Entry[]): void {
    for (const entry of entries) {
      this.entries.set(keyOf(entry), entry);
      this.inUse.add(keyOf(entry));
    }
    this.write();
  }

  async remove(list: ServerList, entry: Entry): Promise<void> {
    try {
      await (entry.isTerminal ? removeTerminal : removeServer)(list, entry.name);
      this.entries.delete(keyOf(entry));
      this.write();
    } finally {
      this.inUse.delete(keyOf(entry));
    }
  }

  get isEmpty(): boolean {
    return this.entries.size === 0;
  }

  /** Those of the server at `base` that no conversation uses any more. */
  left(base: string): readonly Entry[] {
    return [...this.entries.values()].filter((entry) => entry.base === base && !this.inUse.has(keyOf(entry)));
  }

  clear(server: OpenCodeServer, generation: OpenCodeGeneration): Promise<void> {
    this.clearing ??= Promise.all(this.left(server.baseClean).map((entry) => {
      const headers = { ...server.headers, 'x-opencode-directory': encodeOpenCodeDirectoryHeader(entry.directory) };
      return this.remove({ server: { ...server, headers }, generation, directory: entry.directory }, entry).catch(() => {});
    })).then(() => { this.clearing = undefined; });
    return this.clearing;
  }

  private write(): void {
    if (this.path === undefined) return;
    try {
      if (this.entries.size > 0) writeFileAtomic(this.path, JSON.stringify([...this.entries.values()]));
      else rmSync(this.path, { force: true });
    } catch (err) {
      console.warn(`[goodvibes] ${this.path} could not be written: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const records = new Map<string | undefined, PutThere>();

function recordIn(stateDir: string | undefined): PutThere {
  const record = records.get(stateDir) ?? new PutThere(stateDir === undefined ? undefined : join(stateDir, 'opencode-mcp-servers.json'));
  records.set(stateDir, record);
  return record;
}

/** At the start of GoodVibes: takes away what it left there when it ended without doing so. */
export async function takeLeftServersAway(
  stateDir: string,
  readServer: () => Promise<GivenOpenCodeServer | undefined>,
): Promise<void> {
  const record = recordIn(stateDir);
  if (record.isEmpty) return;
  const given = await readServer();
  if (!given) return;
  const headers = { 'content-type': 'application/json', ...(given.password ? { authorization: openCodeAuthorization(given.password) } : {}) };
  const server = { baseClean: givenServerBase(given.address), headers, fetchImpl: fetch };
  if (record.left(server.baseClean).length > 0) await record.clear(server, await checkGivenServer(server));
}

// ---------------------------------------------------------------------------
// A conversation
// ---------------------------------------------------------------------------

type Policy = OpenCodePolicy & { readonly permission: readonly OpenCodePermissionRule[] };

interface JoinInput {
  readonly list: ServerList;
  /** The session in GoodVibes. */
  readonly conversationId: string;
  /** What the level allows. */
  readonly policy: Policy;
  readonly stateDir: string | undefined;
  readonly servers: readonly DriverMcpServerSpec[];
  /** The rules of a conversation that is opened again. */
  readonly rulesBefore: unknown;
  readonly signal?: AbortSignal | undefined;
}

export interface GivenServerConversation {
  /** The rules the session is to have: those of the level, and those that keep it out of what others brought. */
  readonly v1Rules: () => readonly OpenCodePermissionRule[];
  readonly v2Rules: () => readonly OpenCodeV2Rule[];
  /** The session is there: OpenCode gets the servers. Gives the names of those it took. */
  readonly open: (sessionId: () => string, signal?: AbortSignal) => Promise<readonly string[]>;
  /** Before each message: gives those OpenCode did not get to work, or has forgotten because the user has started it again. */
  readonly ensure: () => Promise<void>;
  /** The reply is over: calls that OpenCode does not wait for at the moment end as well. */
  readonly stopCalls: () => void;
  /** Why it has none of the servers, when they could not be brought to where OpenCode runs. */
  readonly problem: string | undefined;
  /** Takes the servers away. */
  readonly leave: () => Promise<void>;
}

export const missingServersNote = (address: string, problem: string): string =>
  `OpenCode works without your MCP servers here. It cannot reach this computer from ${address}, and GoodVibes could not bring them there: ${problem}. `
  + 'If there is a proxy in front of that OpenCode, let it pass WebSockets on. When the address in the settings of OpenCode is empty, '
  + 'GoodVibes starts OpenCode on this computer, where it has them.';

/** For one of them, while OpenCode has others. */
export const missingServerNote = (name: string, reason: string): string =>
  `OpenCode works without the MCP server "${name}" here: ${reason}${/[.!?]$/.test(reason) ? '' : '.'}`;

export async function joinGivenServer(input: JoinInput): Promise<GivenServerConversation> {
  return await runsOnThisComputer(input.list.server.baseClean) ? NearConversation.join(input) : FarConversation.join(input);
}

const deny = (tools: string): OpenCodeV2Rule => ({ action: tools, resource: '*', effect: 'deny' });

/** The conversations with a server on this computer, by the server and the folder. */
const conversations = new Map<string, Set<NearConversation>>();

const folderKey = ({ server, directory }: ServerList): string => JSON.stringify([server.baseClean, directory]);

const keepOutOf = (places: Iterable<number | string>): readonly OpenCodePermissionRule[] =>
  [...places].map((place) => ({ permission: toolsOf(place), pattern: '*', action: 'deny' }));

/**
 * The places a conversation was kept out of. In OpenCode 1 its helpers stay out of them whatever is said later.
 * The lowest of the others is most often the one it had, and so the names it has used before go on counting.
 */
function placesDenied(rules: unknown): readonly number[] {
  return (Array.isArray(rules) ? rules : []).flatMap((entry: Partial<OpenCodePermissionRule & OpenCodeV2Rule> | null) => {
    const { permission, action, effect } = entry ?? {};
    const tools = effect === 'deny' ? action : action === 'deny' ? permission : undefined;
    return typeof tools === 'string' ? placeOf(tools) ?? [] : [];
  });
}

class NearConversation implements GivenServerConversation {
  /** Where the others are. */
  private readonly hidden: Set<number>;
  private readonly told = new Set<number>();
  private sessionId: (() => string) | undefined;
  private adding: Promise<unknown> = Promise.resolve();
  /** For an OpenCode that answers here and yet does not reach this computer, such as one in a container. */
  private readonly brought: BroughtServers;
  private leaving: Promise<void> | undefined;

  private constructor(
    private readonly list: ServerList,
    private readonly policy: Policy,
    private readonly record: PutThere,
    private readonly servers: readonly DriverMcpServerSpec[],
    private readonly place: number | undefined,
    hidden: ReadonlySet<number>,
  ) {
    this.hidden = new Set(hidden);
    this.brought = new BroughtServers(list, record.terminals);
  }

  static async join({ list, policy, stateDir, servers, rulesBefore, signal }: JoinInput): Promise<NearConversation> {
    const record = recordIn(stateDir);
    await record.clear(list.server, list.generation);
    // Without servers of its own it needs no place, and OpenCode need not be asked.
    const states = servers.length > 0 ? await listServers(list, signal).catch(() => undefined) : undefined;
    signal?.throwIfAborted();
    const key = folderKey(list);
    const there = conversations.get(key) ?? new Set();
    conversations.set(key, there);
    // Another GoodVibes on this computer can have put servers there as well.
    const used = new Set([
      ...[...(states ?? [])].flatMap(([name, { status }]) => (status === 'disabled' ? [] : placeOf(name) ?? [])),
      ...[...there].flatMap((other) => other.place ?? []),
    ]);
    const closed = new Set([...used, ...placesDenied(rulesBefore)]);
    let place = 1;
    while (closed.has(place)) place += 1;
    const conversation = new NearConversation(
      list,
      policy,
      record,
      inPlace(servers, place),
      servers.length > 0 ? place : undefined,
      used,
    );
    there.add(conversation);
    return conversation;
  }

  v1Rules(): readonly OpenCodePermissionRule[] {
    for (const place of this.hidden) this.told.add(place);
    return [...this.policy.permission, ...keepOutOf([...this.hidden, ANY_FAR_PLACE])];
  }

  get problem(): string | undefined {
    return this.brought.problem;
  }

  v2Rules(): readonly OpenCodeV2Rule[] {
    for (const place of this.hidden) this.told.add(place);
    return [...openCodeV2Rules(this.policy), ...[...this.hidden, ANY_FAR_PLACE].map((place) => deny(toolsOf(place)))];
  }

  async open(sessionId: () => string, signal?: AbortSignal): Promise<readonly string[]> {
    this.sessionId = sessionId;
    // Others can have come since the session was given its rules.
    await this.tellNew();
    const { place, list } = this;
    if (place === undefined) return [];
    await Promise.all([...(conversations.get(folderKey(list)) ?? [])].map((other) => (other === this ? undefined : other.keepOut(place))));
    this.record.add(this.servers.map(({ id: name }) => ({ base: list.server.baseClean, directory: list.directory, name })));
    const adding = this.give(this.servers);
    // Given up here, OpenCode would go on connecting to one that is taken away already.
    this.adding = adding;
    await (signal ? doneOrAborted(adding, signal) : adding);
    signal?.throwIfAborted();
    return adding;
  }

  async ensure(): Promise<void> {
    if (this.leaving) return;
    try {
      await this.brought.ensure();
      const reached = this.servers.filter(({ id }) => !this.brought.has(id));
      if (reached.length === 0) return;
      const states = await listServers(this.list);
      const connected = reached.filter(({ id }) => states.get(id)?.status === 'connected');
      for (const { id } of connected) this.list.failures?.delete(id);
      const missing = reached.filter(({ id }) => (states.get(id)?.status ?? 'failed') === 'failed');
      if (missing.length === 0 || this.leaving) return;
      this.adding = this.give(missing, connected.length > 0);
      await this.adding;
    } catch (err) {
      if (!this.leaving) console.warn(`[goodvibes] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  stopCalls(): void {
    this.brought.stopCalls();
  }

  leave(): Promise<void> {
    this.leaving ??= (async () => {
      const { list, place } = this;
      await this.brought.stop();
      await this.adding.catch(() => {});
      if (this.sessionId && place !== undefined) {
        await Promise.all(this.servers.map(({ id: name }) =>
          this.record.remove(list, { base: list.server.baseClean, directory: list.directory, name }).catch(() => {})));
      }
      await this.brought.close();
      const there = conversations.get(folderKey(list));
      there?.delete(this);
      if (there?.size === 0) conversations.delete(folderKey(list));
    })();
    return this.leaving;
  }

  private async give(servers: readonly DriverMcpServerSpec[], hasReachedOne = false): Promise<readonly string[]> {
    const { taken, unreached } = await giveServers(this.list, servers);
    // Where it reached one, it can reach this computer.
    return hasReachedOne || taken.length > 0 || unreached.length === 0 ? taken : this.brought.open(unreached);
  }

  private async keepOut(place: number): Promise<void> {
    this.hidden.add(place);
    await this.tellNew();
  }

  /** OpenCode 1 adds rules to those of the session, OpenCode 2 puts them in their place. */
  private async tellNew(): Promise<void> {
    const fresh = [...this.hidden].filter((place) => !this.told.has(place));
    if (!this.sessionId || fresh.length === 0 || this.leaving) return;
    for (const place of fresh) this.told.add(place);
    const isV2 = this.list.generation === 'v2';
    try {
      const path = `${isV2 ? '/api/session' : '/session'}/${encodeSafePathSegment(this.sessionId(), 'sessionId')}`;
      const response = await requestOpenCode(this.list.server, 'PATCH', path, {
        body: isV2 ? { permissions: this.v2Rules() } : { permission: keepOutOf(fresh) },
      });
      if (!response.ok) throw new Error(await refusalOf(response));
      await discardBody(response);
    } catch (err) {
      console.warn(`[goodvibes] OpenCode did not take the rules for a second conversation: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** With an OpenCode on another computer. Nobody can say who else has a conversation there. */
class FarConversation implements GivenServerConversation {
  /** Who has the names of a place. A conversation that is opened again has the same, and can come before the end of the last. */
  private static readonly holders = new Map<string, FarConversation>();
  private readonly place: number;
  private readonly key: string;
  private readonly brought: BroughtServers;
  /** The names in OpenCode's list. */
  private listed: readonly string[] = [];
  private leaving: Promise<void> | undefined;

  private constructor(private readonly input: JoinInput, private readonly record: PutThere) {
    const { list, conversationId } = input;
    const [first, last] = FAR_PLACES;
    this.place = first + (createHash('sha256').update(conversationId).digest().readUInt32BE() % (last - first + 1));
    this.key = JSON.stringify([folderKey(list), this.place]);
    this.brought = new BroughtServers(list, record.terminals, (names) => {
      this.listed = [...this.listed, ...names];
      record.add(names.map((name) => this.entry(name)));
    });
  }

  static async join(input: JoinInput): Promise<FarConversation> {
    const record = recordIn(input.stateDir);
    await record.clear(input.list.server, input.list.generation);
    return new FarConversation(input, record);
  }

  get problem(): string | undefined {
    return this.brought.problem;
  }

  v1Rules(): readonly OpenCodePermissionRule[] {
    return [...this.input.policy.permission, ...keepOutOf(this.otherPlaces())];
  }

  v2Rules(): readonly OpenCodeV2Rule[] {
    return [...openCodeV2Rules(this.input.policy), ...this.otherPlaces().map((place) => deny(toolsOf(place)))];
  }

  async open(_sessionId: () => string, signal?: AbortSignal): Promise<readonly string[]> {
    const { holders } = FarConversation;
    const before = holders.get(this.key);
    holders.set(this.key, this);
    await before?.leaving;
    return this.brought.open(inPlace(this.input.servers, this.place), signal);
  }

  async ensure(): Promise<void> {
    if (this.leaving) return;
    await this.brought.ensure().catch((err: unknown) => {
      if (!this.leaving) console.warn(`[goodvibes] ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  stopCalls(): void {
    this.brought.stopCalls();
  }

  leave(): Promise<void> {
    this.leaving ??= (async () => {
      const { holders } = FarConversation;
      await this.brought.stop();
      if (holders.get(this.key) === this) {
        await Promise.all(this.listed.map((name) => this.record.remove(this.input.list, this.entry(name)).catch(() => {})));
      }
      await this.brought.close();
      if (holders.get(this.key) === this) holders.delete(this.key);
    })();
    return this.leaving;
  }

  private entry(name: string): Entry {
    const { server, directory } = this.input.list;
    return { base: server.baseClean, directory, name };
  }

  /** Every place but its own: those with fewer digits, and those that have another digit somewhere. */
  private otherPlaces(): readonly string[] {
    return [...String(this.place)].flatMap((own, at) => [
      ...(at > 0 ? ['?'.repeat(at)] : []),
      ...[...'0123456789'].filter((digit) => digit !== own).map((digit) => `${'?'.repeat(at)}${digit}${'?'.repeat(FAR_DIGITS - 1 - at)}`),
    ]);
  }
}
