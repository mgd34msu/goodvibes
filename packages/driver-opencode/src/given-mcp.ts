/**
 * The MCP servers of GoodVibes in an OpenCode server that the user runs. That server has one list for all
 * conversations in a folder, the user's own included. So each conversation of GoodVibes puts its servers there
 * under names of its own, is kept out of what the others brought, and takes its own away when it closes.
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { readFileSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { doneOrAborted, type DriverMcpServerSpec } from '@goodvibes/driver-core';
import { writeFileAtomic } from '@goodvibes/sandbox';
import { attachableName, AttachedServers } from './attached-servers.ts';
import { checkGivenServer, givenServerBase, openCodeAuthorization, type GivenOpenCodeServer } from './given-server.ts';
import {
  discardBody,
  encodeOpenCodeDirectoryHeader,
  encodeSafePathSegment,
  pause,
  refusalOf,
  requestOpenCode,
  type OpenCodeGeneration,
  type OpenCodePermissionRule,
  type OpenCodePolicy,
  type OpenCodeServer,
} from './session-controls.ts';
import { giveSessionServers, listServers, placeOf, removeServer, withinConnectLimit, type ServerList } from './session-servers.ts';
import { openCodeV2Rules, type OpenCodeV2Rule } from './v2.ts';

/** A conversation with a server on another computer has a place of five digits, always the same. */
const FAR_PLACES = [10_000, 99_999] as const;
const FAR_DIGITS = 5;
const CONNECTING_CHECK_MS = 100;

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
async function runsOnThisComputer(address: string): Promise<boolean> {
  const host = new URL(address).hostname.replace(/^\[|\]$/g, '');
  const own = new Set(Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map((entry) => entry.address)));
  const found = await lookup(host, { all: true }).catch(() => []);
  return found.some((entry) => own.has(entry.address) || /^(?:127\.|::1$|0\.0\.0\.0$|::$)/.test(entry.address));
}

// ---------------------------------------------------------------------------
// What stands in the user's server
// ---------------------------------------------------------------------------

interface Entry {
  readonly base: string;
  readonly directory: string;
  readonly name: string;
}

const keyOf = ({ base, directory, name }: Entry): string => JSON.stringify([base, directory, name]);

function readEntries(path: string): readonly Entry[] {
  try {
    const kept: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return (Array.isArray(kept) ? kept : []).flatMap((entry: Partial<Entry> | null) => {
      const { base, directory, name } = entry ?? {};
      return typeof base === 'string' && typeof directory === 'string' && typeof name === 'string' ? [{ base, directory, name }] : [];
    });
  } catch {
    return [];
  }
}

/** Every server that was put there and not taken away yet, on disk for the case that GoodVibes ends without doing so. */
class PutThere {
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
      await removeServer(list, entry.name);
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
  /** Before each message: OpenCode has forgotten the servers if the user has started it again. */
  readonly ensure: () => Promise<void>;
  /** Takes the servers away. */
  readonly leave: () => Promise<void>;
}

/** Nothing for an OpenCode 1 on another computer, which has no way to the servers. */
export async function joinGivenServer(input: JoinInput): Promise<GivenServerConversation | undefined> {
  if (await runsOnThisComputer(input.list.server.baseClean)) return NearConversation.join(input);
  return input.list.generation === 'v2' ? new FarConversation(input) : undefined;
}

const deny = (tools: string): OpenCodeV2Rule => ({ action: tools, resource: '*', effect: 'deny' });

/** The conversations with a server on this computer, by the server and the folder. */
const conversations = new Map<string, Set<NearConversation>>();

const folderKey = ({ server, directory }: ServerList): string => JSON.stringify([server.baseClean, directory]);

const keepOutOf = (places: Iterable<number>): readonly OpenCodePermissionRule[] =>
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
  private taken: readonly string[] = [];
  /** For an OpenCode that answers here and yet does not reach this computer, such as one in a container. */
  private readonly attached: AttachedServers;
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
    this.attached = new AttachedServers(list);
  }

  static async join({ list, policy, stateDir, servers, rulesBefore, signal }: JoinInput): Promise<NearConversation> {
    const record = recordIn(stateDir);
    await record.clear(list.server, list.generation);
    // Without servers of its own it needs no place, and OpenCode need not be asked.
    const states = servers.length > 0 ? await listServers(list, signal).catch(() => new Map<string, string>()) : new Map<string, string>();
    signal?.throwIfAborted();
    const key = folderKey(list);
    const there = conversations.get(key) ?? new Set();
    conversations.set(key, there);
    // Another GoodVibes on this computer can have put servers there as well.
    const used = new Set([
      ...[...states].flatMap(([name, state]) => (state === 'disabled' ? [] : placeOf(name) ?? [])),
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
    return [...this.policy.permission, ...keepOutOf(this.hidden)];
  }

  v2Rules(): readonly OpenCodeV2Rule[] {
    for (const place of this.hidden) this.told.add(place);
    return [...openCodeV2Rules(this.policy), ...[...this.hidden, '?'.repeat(FAR_DIGITS)].map((place) => deny(toolsOf(place)))];
  }

  async open(sessionId: () => string, signal?: AbortSignal): Promise<readonly string[]> {
    this.sessionId = sessionId;
    // Others can have come since the session was given its rules.
    await this.tellNew();
    const { place, list } = this;
    if (place === undefined) return [];
    await Promise.all([...(conversations.get(folderKey(list)) ?? [])].map((other) => (other === this ? undefined : other.keepOut(place))));
    this.record.add(this.servers.map(({ id: name }) => ({ base: list.server.baseClean, directory: list.directory, name })));
    this.adding = this.give(this.servers).then((names) => { this.taken = names; });
    // Given up here, OpenCode would go on connecting to one that is taken away already.
    await (signal ? doneOrAborted(this.adding, signal) : this.adding);
    signal?.throwIfAborted();
    return this.taken;
  }

  async ensure(): Promise<void> {
    if (this.taken.length === 0 || this.leaving) return;
    try {
      await this.attached.ensure(this.taken);
      const listed = this.servers.filter(({ id }) => this.taken.includes(id) && !this.attached.has(id));
      if (listed.length === 0) return;
      const states = await listServers(this.list);
      const gone = listed.filter(({ id }) => (states.get(id) ?? 'failed') === 'failed');
      if (gone.length === 0) return;
      this.adding = this.give(gone);
      await this.adding;
    } catch (err) {
      console.warn(`[goodvibes] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  leave(): Promise<void> {
    this.leaving ??= (async () => {
      const { list, place } = this;
      await this.adding.catch(() => {});
      this.attached.close();
      if (this.sessionId && place !== undefined) {
        await Promise.all(this.servers.map(({ id: name }) =>
          this.record.remove(list, { base: list.server.baseClean, directory: list.directory, name }).catch(() => {})));
      }
      const there = conversations.get(folderKey(list));
      there?.delete(this);
      if (there?.size === 0) conversations.delete(folderKey(list));
    })();
    return this.leaving;
  }

  private async give(servers: readonly DriverMcpServerSpec[]): Promise<readonly string[]> {
    const { list } = this;
    const taken = await giveSessionServers(list, servers);
    if (list.generation === 'v1' || taken.length === 0) return taken;
    // OpenCode 2 takes one before it has tried to reach it.
    let states = await listServers(list);
    for (const limit = withinConnectLimit(); taken.some((id) => states.get(id) === 'pending') && !limit.aborted;) {
      await pause(CONNECTING_CHECK_MS);
      states = await listServers(list);
    }
    const unreached = servers.filter(({ id }) => states.get(id) === 'failed');
    if (unreached.length === 0) return taken;
    await Promise.all(unreached.map(({ id }) => removeServer(list, id).catch(() => {})));
    const attached = await this.attached.open(unreached);
    return taken.filter((id) => !unreached.some((spec) => spec.id === id) || attached.includes(id));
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

/** With an OpenCode 2 on another computer. Nobody can say who else has a conversation there. */
class FarConversation implements GivenServerConversation {
  private readonly place: number;
  private readonly attached: AttachedServers;
  private taken: readonly string[] = [];

  constructor(private readonly input: JoinInput) {
    const [first, last] = FAR_PLACES;
    this.place = first + (createHash('sha256').update(input.conversationId).digest().readUInt32BE() % (last - first + 1));
    this.attached = new AttachedServers(input.list);
  }

  v1Rules(): readonly OpenCodePermissionRule[] {
    return this.input.policy.permission;
  }

  /** Every place but its own: those with fewer digits, and those that have another digit somewhere. */
  v2Rules(): readonly OpenCodeV2Rule[] {
    const others = [...String(this.place)].flatMap((own, at) => [
      ...(at > 0 ? ['?'.repeat(at)] : []),
      ...[...'0123456789'].filter((digit) => digit !== own).map((digit) => `${'?'.repeat(at)}${digit}${'?'.repeat(FAR_DIGITS - 1 - at)}`),
    ]);
    return [...openCodeV2Rules(this.input.policy), ...others.map((place) => deny(toolsOf(place)))];
  }

  async open(_sessionId: () => string, signal?: AbortSignal): Promise<readonly string[]> {
    this.taken = await this.attached.open(inPlace(this.input.servers, this.place), signal);
    signal?.throwIfAborted();
    return this.taken;
  }

  ensure(): Promise<void> {
    return this.attached.ensure(this.taken);
  }

  async leave(): Promise<void> {
    this.attached.close();
  }
}
