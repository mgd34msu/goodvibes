/**
 * The helpers an Antigravity conversation has started. `agy` reports a helper's call as finished once the
 * helper runs, and nothing after that. What it goes by itself is in files: every agent, the conversation
 * included, has a folder `brain/<id>/.system_generated` with the messages it got, the helpers it
 * started and a transcript. A helper counts as at work until these files prove that it is not.
 */
import { closeSync, fstatSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AcpHelper, AcpUnseenWork } from '@goodvibes/driver-acp';
import { GrowingRecord, type RanCommand } from '@goodvibes/driver-core';
import { Pace, type HeldFolder } from '@goodvibes/sandbox';
import { findOwnFolder, openFileIn, readEnd } from './managed-folders.ts';
import type { AntigravityProfilePaths } from './profile.ts';

type Paths = Pick<AntigravityProfilePaths, 'profileDir' | 'appDataDir'>;
type Json = Readonly<Record<string, unknown>>;

const AGENT_ID = /^[A-Za-z0-9-]{1,64}$/;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_HELPERS = 1_024;
const MAX_MESSAGES = 8_192;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
/** Helpers of helpers of helpers are looked at, no deeper. */
const MAX_DEPTH = 4;
/** Beside the messages: which of them the agent has read. */
const RECEIPTS = 'read.json';

function asRecord(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
}

const words = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Nothing when there is no such file. Throws for one that is too large or is not a JSON object. */
function readJsonIn(folder: HeldFolder, name: string): Json | undefined {
  const fd = openFileIn(folder, name);
  if (fd === undefined) return undefined;
  try {
    if (fstatSync(fd).size > MAX_FILE_BYTES) throw new Error('Too large');
    const value = asRecord(JSON.parse(readFileSync(fd, 'utf8')));
    if (!value) throw new Error('Not an object');
    return value;
  } finally {
    closeSync(fd);
  }
}

async function jsonFilesIn(folder: HeldFolder, limit: number): Promise<readonly string[]> {
  const files = (await folder.entries()).map(({ name }) => name).filter((name) => name.endsWith('.json'));
  if (files.length > limit) throw new Error(`Too many files in ${folder.path}`);
  return files;
}

/** A message in an agent's inbox. One without a time counts as newer than every other. */
interface Message {
  readonly file: string;
  readonly id: string;
  /** The agent it is from or about; `system` for `agy` itself. */
  readonly from: string;
  readonly at: number;
  readonly priority: string;
  readonly text: string;
  /** The call that started the agent whose inbox this is. */
  readonly startedBy: { readonly agent: string | undefined; readonly callId: string } | undefined;
}

function toMessage(file: string, json: Json): Message {
  const about = asRecord(json['sourceMetadata']);
  const tool = asRecord(about?.['tool']);
  const call = asRecord(tool?.['toolCall']);
  const sender = words(json['sender']);
  const at = Date.parse(words(json['timestamp']));
  const isStart = call?.['name'] === 'invoke_subagent' || call?.['name'] === 'swarm';
  return {
    file,
    id: words(json['id']),
    from: (sender === 'system' && words(about?.['conversationId'])) || sender,
    at: Number.isNaN(at) ? Number.POSITIVE_INFINITY : at,
    priority: words(json['priority']),
    text: words(json['content']),
    startedBy: isStart && words(call['id']) ? { agent: words(tool?.['conversationId']) || undefined, callId: words(call['id']) } : undefined,
  };
}

/** `agy` tells an agent that all its helpers were stopped, by the user or because `agy` was started anew. */
function saysAllStopped({ from, text }: Message): boolean {
  return from === 'system' && text.startsWith('[Notice]') && /stopped due to (?:server restart|user force cancellation)/.test(text);
}

interface TranscriptLine {
  readonly index: number;
  readonly type: string;
  readonly status: string;
  readonly at: number;
  readonly text: string | undefined;
  readonly model: string | undefined;
  readonly calls: ReadonlyArray<{ readonly name: string; readonly input: Json }>;
}

/** The lines that say something but answer no tool call. */
const NO_RESULT: ReadonlySet<string> = new Set(['PLANNER_RESPONSE', 'SYSTEM_MESSAGE', 'USER_INPUT', 'CHECKPOINT', 'ERROR_MESSAGE']);

/** What the lines say of a command that goes on in the background. */
const wentOn = (text: string): string | undefined => /^Tool is running as a background task with task id: (\S+)$/mu.exec(text)?.[1];
const cancelledTasks = (text: string): readonly string[] => [...text.matchAll(/^Task "([^"]+)" cancelled\.\s*$/gmu)].map(([, id]) => id!);
/** With the text that says how each has ended. */
const finishedTasks = (text: string): ReadonlyArray<readonly [id: string, result: string]> =>
  [...text.matchAll(/\bTask id "([^"]+)" finished with result:/gu)].map(({ index, 1: id }) => [id!, text.slice(index)]);
const hasGoneWell = (result: string): boolean => /^Command exited with code (-?\d+)\.$/mu.exec(result)?.[1] === '0';

interface Transcript {
  readonly bytes: number;
  readonly lines: readonly TranscriptLine[];
}

interface Started {
  readonly id: string;
  readonly role: string;
  readonly isKilled: boolean;
  /** Where it works. */
  readonly folder: string | undefined;
}

/** What the swarm's list says of a worker: parked ones wait to be woken and hold nobody up. */
type WorkerState = 'working' | 'parked' | 'ended';

/** The files of one agent. Messages never change once they are written, so each is read once. */
class AgentFiles {
  private readonly messages = new Map<string, Message>();
  private readonly record = new GrowingRecord();
  private readonly commands = new RanCommands();
  private reading: Promise<unknown> = Promise.resolve();

  constructor(private readonly paths: Paths, readonly id: string) {}

  /** Reads something in one of the agent's folders; nothing when that isn't there. */
  private async within<T>(name: string, read: (folder: HeldFolder) => T | Promise<T>): Promise<T | undefined> {
    const { profileDir, appDataDir } = this.paths;
    const folder = AGENT_ID.test(this.id)
      ? findOwnFolder(profileDir, join(appDataDir, 'brain', this.id, '.system_generated', name))
      : undefined;
    try {
      return folder && await read(folder);
    } finally {
      folder?.close();
    }
  }

  /** Throws when a message cannot be read: then nothing about the helpers is certain. */
  async inbox(): Promise<readonly Message[]> {
    let failure: unknown;
    const files = await this.within('messages', async (folder) => {
      const names = (await jsonFilesIn(folder, MAX_MESSAGES)).filter((name) => name !== RECEIPTS);
      const pace = new Pace();
      for (const name of names) {
        if (this.messages.has(name)) continue;
        try {
          const json = readJsonIn(folder, name);
          if (json) this.messages.set(name, toMessage(name, json));
        } catch (err) {
          failure ??= err;
        }
        if (pace.isDue()) await pace.rest();
      }
      return names;
    });
    if (failure !== undefined) throw failure;
    return (files ?? []).flatMap((name) => this.messages.get(name) ?? []);
  }

  /** The messages that could be read, whatever is wrong with the others. */
  async readableInbox(): Promise<readonly Message[]> {
    return this.inbox().catch(() => [...this.messages.values()]);
  }

  /** The messages the agent has not taken in yet that make it go on. */
  async urgentUnread(): Promise<readonly Message[]> {
    const urgent = (await this.inbox()).filter(({ priority }) => priority === 'MESSAGE_PRIORITY_HIGH');
    if (urgent.length === 0) return [];
    const read = await this.within('messages', (folder) => readJsonIn(folder, RECEIPTS)) ?? {};
    return urgent.filter(({ file, id }) => ![file, basename(file, '.json'), id].some((name) => name && read[name] === true));
  }

  async started(): Promise<readonly Started[]> {
    return await this.within('subagents', async (folder) => {
      const found: Started[] = [];
      const pace = new Pace();
      for (const name of await jsonFilesIn(folder, MAX_HELPERS)) {
        const id = basename(name, '.json');
        const json = AGENT_ID.test(id) ? readJsonIn(folder, name) : undefined;
        if (json && (json['conversationId'] === undefined || json['conversationId'] === id)) {
          const role = words(asRecord(json['subagentDescriptor'])?.['role']).trim();
          found.push({ id, role, isKilled: json['state'] === 'SUBAGENT_STATE_KILLED', folder: firstFolder(json['workspaceUris']) });
        }
        if (pace.isDue()) await pace.rest();
      }
      return found;
    }) ?? [];
  }

  async workers(): Promise<ReadonlyMap<string, WorkerState>> {
    const list = await this.within('swarm', (folder) => readJsonIn(folder, 'members.json'));
    const members = Object.values(asRecord(list?.['members']) ?? {});
    return new Map(members.flatMap((entry) => {
      const member = asRecord(entry);
      const id = words(member?.['conversation_id']);
      if (!member || !id || member['role'] === 'coordinator') return [];
      const wanted = words(member['desired_state']);
      const phase = words(member['phase']);
      const isOver = member['killed'] === true || [wanted, phase].some((is) => is === 'KILLED' || is === 'STOPPED');
      const runs = [wanted, phase].every((is) => is === '' || is === 'RUNNING');
      return [[id, isOver ? 'ended' : member['wake_mode'] !== 'working' ? 'parked' : runs ? 'working' : 'ended'] as const];
    }));
  }

  /** The end of the transcript, oldest line first. */
  async transcript(): Promise<Transcript> {
    return await this.within('logs', (folder) => {
      const fd = openFileIn(folder, 'transcript.jsonl');
      if (fd === undefined) return undefined;
      try {
        const { size, end } = readEnd(fd, TRANSCRIPT_TAIL_BYTES);
        const lines = end.toString('utf8').split('\n');
        // The end can begin in the middle of a line.
        if (size > TRANSCRIPT_TAIL_BYTES) lines.shift();
        return { bytes: size, lines: lines.flatMap(toTranscriptLine) };
      } finally {
        closeSync(fd);
      }
    }) ?? { bytes: 0, lines: [] };
  }

  /** The commands that have ended since the last time, and those that have no result yet. `folder`: where they run. */
  ran(folder: string | undefined, since: number): Promise<readonly RanCommand[]> {
    const read = this.reading.then(async () => {
      await this.within('logs', async (logs) => {
        // The other one cuts off what is long.
        const fd = openFileIn(logs, 'transcript_full.jsonl');
        if (fd === undefined) return;
        try {
          await this.record.read(fd, (line) => { for (const said of toTranscriptLine(line.toString('utf8'))) this.commands.take(said); });
        } finally {
          closeSync(fd);
        }
      });
      return this.commands.taken()
        .filter(({ startedAt }) => !(startedAt < since))
        .map((command) => ({
          ...command,
          startedAt: command.startedAt || since,
          folder: folder === undefined ? command.folder : resolve(folder, command.folder ?? '.'),
        }));
    });
    this.reading = read.catch(() => {});
    return read;
  }
}

function firstFolder(uris: unknown): string | undefined {
  try {
    return Array.isArray(uris) ? fileURLToPath(words(uris[0])) : undefined;
  } catch {
    // Not a folder of this computer.
    return undefined;
  }
}

/** The commands that an agent has run, by its transcript, see `openWork`. */
class RanCommands {
  private awaited: Array<RanCommand | undefined> = [];
  private readonly inBackground = new Map<string, RanCommand>();
  private ended: RanCommand[] = [];

  take({ type, status, at, text = '', calls }: TranscriptLine): void {
    if (type === 'PLANNER_RESPONSE') {
      // Those before it that got no result were cut off.
      this.ended.push(...this.awaited.filter((command) => command !== undefined));
      this.awaited = calls.map(({ name, input }) => {
        const line = name === 'run_command' ? words(input['CommandLine']) : '';
        return line.trim() ? { text: line, folder: words(input['Cwd']) || undefined, startedAt: at, isDone: false } : undefined;
      });
      return;
    }
    for (const id of cancelledTasks(text)) this.endTask(id, false);
    for (const [id, result] of finishedTasks(text)) this.endTask(id, hasGoneWell(result));
    if (NO_RESULT.has(type)) return;
    const command = this.awaited.shift();
    if (!command) return;
    const task = wentOn(text);
    if (task) this.inBackground.set(task, command);
    else this.ended.push({ ...command, isDone: !isRunning(status) && hasGoneWell(text) });
  }

  /** Gives each that has ended once, and one that still runs every time. */
  taken(): readonly RanCommand[] {
    const { ended } = this;
    this.ended = [];
    return [...ended, ...this.awaited.filter((command) => command !== undefined), ...this.inBackground.values()];
  }

  private endTask(id: string, isDone: boolean): void {
    const command = this.inBackground.get(id);
    if (command && this.inBackground.delete(id)) this.ended.push({ ...command, isDone });
  }
}

function toTranscriptLine(line: string): readonly TranscriptLine[] {
  if (!line.trim()) return [];
  let json: Json | null;
  try {
    json = asRecord(JSON.parse(line));
  } catch {
    return [];
  }
  const { step_index: index, type, status, created_at: at, content, model, tool_calls: calls } = json ?? {};
  if (typeof type !== 'string') return [];
  return [{
    index: typeof index === 'number' ? index : -1,
    type,
    status: words(status),
    at: Date.parse(words(at)),
    text: typeof content === 'string' ? content : undefined,
    model: words(model) || undefined,
    calls: (Array.isArray(calls) ? calls : []).map(asRecord).map((call) => ({ name: words(call?.['name']), input: asRecord(call?.['args']) ?? {} })),
  }];
}

const isRunning = (status: string): boolean => ['RUNNING', 'PENDING', 'IN_PROGRESS'].includes(status);

/**
 * What a worker of the swarm still has open, by its transcript. The results follow in the order of
 * the calls. A command that `agy` puts into the background gets a task id, and a message once it is done.
 */
function openWork(lines: readonly TranscriptLine[], startedAt: number): { readonly runsCommand: boolean; readonly awaitsTool: boolean } {
  let awaited: Array<{ readonly name: string; readonly at: number }> = [];
  const tasks = new Set<string>();
  let runningCommands = 0;
  for (const { type, status, at, text = '', calls } of lines) {
    if (type === 'PLANNER_RESPONSE') {
      awaited = calls.map(({ name }) => ({ name, at }));
      continue;
    }
    for (const id of cancelledTasks(text)) tasks.delete(id);
    for (const [id] of finishedTasks(text)) tasks.delete(id);
    if (NO_RESULT.has(type)) continue;
    const call = awaited.shift();
    // A command from before this `agy` was started has ended with the one before.
    if (call?.name !== 'run_command' || call.at < startedAt) continue;
    const task = wentOn(text);
    if (task) tasks.add(task);
    else if (isRunning(status)) runningCommands += 1;
  }
  return {
    runsCommand: tasks.size > 0 || runningCommands > 0,
    awaitsTool: awaited.some(({ name, at }) => name !== 'swarm_wait' && !(at < startedAt)),
  };
}

/** Everything `agy` has on file about the agents of the conversations of one run of it. */
export class AntigravityHelpers {
  private readonly agents = new Map<string, AgentFiles>();
  /** The call each helper was started by. It never changes. */
  private readonly startedBy = new Map<string, string>();
  /** What was run before this `agy` was told of then. Times are written to the second. */
  private readonly begunAt = Math.floor(Date.now() / 1_000) * 1_000;

  constructor(private readonly paths: Paths) {}

  private agent(id: string): AgentFiles {
    let agent = this.agents.get(id);
    if (!agent) this.agents.set(id, agent = new AgentFiles(this.paths, id));
    return agent;
  }

  private async callOf(helper: string, sessionId: string): Promise<string | undefined> {
    const known = this.startedBy.get(helper);
    if (known) return known;
    const start = (await this.agent(helper).readableInbox())
      .find((m) => m.from === sessionId && m.startedBy && (m.startedBy.agent ?? sessionId) === sessionId)?.startedBy;
    if (start) this.startedBy.set(helper, start.callId);
    return start?.callId;
  }

  /** The helpers at work, and those of `calls` that are not any more. One call can start several. */
  async helpers(sessionId: string, calls: ReadonlySet<string>): Promise<readonly AcpHelper[]> {
    const session = this.agent(sessionId);
    const [started, workers] = await Promise.all([session.started(), session.workers()]);
    const byCall = new Map<string, Array<Started & { readonly isWorking: boolean; readonly report: string }>>();
    await Promise.all(started.map(async (helper) => {
      const callId = await this.callOf(helper.id, sessionId);
      if (!callId) return;
      const isWorking = await this.isAtWork(helper, session, workers, [sessionId]);
      if (!isWorking && !calls.has(callId)) return;
      const reports = (await session.readableInbox()).filter((m) => m.from === helper.id);
      const group = byCall.get(callId) ?? [];
      group.push({ ...helper, isWorking, report: reports.sort((a, b) => a.at - b.at).at(-1)?.text.trim() ?? '' });
      byCall.set(callId, group);
    }));
    return [...byCall].map(([callId, group]) => {
      const reports = group.filter(({ report }) => report);
      return {
        callId,
        title: group.map(({ role }) => role).filter(Boolean).join(', '),
        isWorking: group.some(({ isWorking }) => isWorking),
        report: reports.map(({ role, report }) => (reports.length > 1 && role ? `${role}: ${report}` : report)).join('\n\n') || undefined,
        readRan: () => this.ranBy(group),
      };
    });
  }

  /** What these helpers and those they have started have run since the last time. */
  private async ranBy(helpers: readonly Started[], depth = 1): Promise<readonly RanCommand[]> {
    const found = await Promise.all(helpers.map(async ({ id, folder }) => {
      const own = this.agent(id);
      const below = depth < MAX_DEPTH ? await own.started().catch(() => []) : [];
      return [await own.ran(folder, this.begunAt).catch(() => []), await this.ranBy(below, depth + 1)];
    }));
    return found.flat(2);
  }

  /** `line` holds the agents above the helper, the conversation first. */
  private async isAtWork(
    helper: Started,
    parent: AgentFiles,
    workers: ReadonlyMap<string, WorkerState>,
    line: readonly string[],
  ): Promise<boolean> {
    if (helper.isKilled) return false;
    const own = this.agent(helper.id);
    const worker = workers.get(helper.id);
    if (worker && worker !== 'working') return false;
    try {
      const received = await parent.inbox();
      const stoppedAt = Math.max(...received.filter(saysAllStopped).map(({ at }) => at), Number.NEGATIVE_INFINITY);
      if (stoppedAt > Number.NEGATIVE_INFINITY && await this.stayedStopped(own, stoppedAt, worker !== undefined)) return false;
      if (worker) return true;
      // It has reported, was told nothing since, and has no helper of its own that still works for it.
      const reportedAt = Math.max(...received.filter(({ from }) => from === helper.id).map(({ at }) => at), Number.NEGATIVE_INFINITY);
      if (reportedAt === Number.NEGATIVE_INFINITY) return true;
      if ((await own.inbox()).some(({ from, at }) => line.includes(from) && at > reportedAt)) return true;
      if (line.length >= MAX_DEPTH) return false;
      const [below, workersBelow] = await Promise.all([own.started(), own.workers()]);
      const atWork = await Promise.all(below.map((child) => this.isAtWork(child, own, workersBelow, [...line, helper.id])));
      return atWork.includes(true);
    } catch {
      return true;
    }
  }

  /** Whether an agent has done nothing since `agy` stopped it, and has nothing that wakes it. */
  private async stayedStopped(agent: AgentFiles, stoppedAt: number, isWorker: boolean): Promise<boolean> {
    // Times are written to the second.
    const second = Math.floor(stoppedAt / 1_000) * 1_000;
    const before = (await agent.transcript()).lines.at(-1);
    if (!before || !(before.at < second)) return false;
    if (isWorker && before.type !== 'PLANNER_RESPONSE' && before.status !== 'CANCELED') return false;
    if ((await agent.inbox()).some(({ at, priority }) => at >= second && priority !== 'MESSAGE_PRIORITY_LOW')) return false;
    if ((await agent.urgentUnread()).length > 0) return false;
    // It may have gone on while the rest was read.
    return (await agent.transcript()).lines.at(-1)?.index === before.index;
  }

  /** Whether the conversation replies once more: a message is there that it has not answered. */
  async hasPendingReply(sessionId: string): Promise<boolean> {
    const session = this.agent(sessionId);
    if ((await session.urgentUnread()).length > 0) return true;
    const last = (await session.transcript()).lines.at(-1);
    if (last?.type !== 'SYSTEM_MESSAGE') return false;
    return last.text === undefined || last.text.includes('priority=MESSAGE_PRIORITY_HIGH') || !last.text.includes('priority=MESSAGE_PRIORITY_LOW');
  }

  /** The work of the swarm, which `agy` reports nowhere. */
  async unseenWork(sessionId: string, startedAt: number): Promise<AcpUnseenWork | undefined> {
    const workers = [...await this.agent(sessionId).workers()].filter(([, state]) => state !== 'ended');
    const found = await Promise.all(workers.map(async ([id, state]) => {
      const { bytes, lines } = await this.agent(id).transcript();
      const { runsCommand, awaitsTool } = openWork(lines, startedAt);
      const isWorking = state === 'working';
      // A parked worker only counts for a command it has left running.
      return isWorking || runsCommand
        ? { isBusy: runsCommand || (isWorking && awaitsTool), mark: `${id}:${bytes}:${lines.at(-1)?.index ?? -1}` }
        : undefined;
    }));
    const atWork = found.filter((worker) => worker !== undefined);
    return atWork.length > 0
      ? { isBusy: atWork.some(({ isBusy }) => isBusy), marks: atWork.map(({ mark }) => mark) }
      : undefined;
  }

  async usedModel(sessionId: string): Promise<string | undefined> {
    const { lines } = await this.agent(sessionId).transcript();
    const asked = lines.findLastIndex(({ type }) => type === 'USER_INPUT');
    return lines.slice(asked + 1).findLast(({ type, model }) => type === 'PLANNER_RESPONSE' && model !== undefined)?.model;
  }
}
