/**
 * The chats whose agent has worked on another of the user's machines. With the next message it goes on there, in the
 * session it has there, and a message for a machine that can't be reached waits until it can.
 */
import { statSync } from 'node:fs';
import {
  AttachmentRecordSchema, AutonomyLevelSchema, DriverIdSchema, OptionValueSchema, PermissionModeSchema, writtenOf, type AttachmentRecord, type MessageRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import { orAborted } from '@goodvibes/driver-core';
import { HERE, type MessageForElsewhere, type PlaceOfTurn, type SentBy, type TurnsElsewhere } from '@goodvibes/kernel';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import { readPieceAt } from './file-upload-chunks.ts';
import { replyOf } from './cluster-agent-replies.ts';
import type { ClusterBridgeDaemonPort } from './cluster-bridges.ts';
import { chosenFor, ChosenSchema } from './handoff-security.ts';
import { machineName } from './mesh-request-client.ts';
import { heldFilePath } from './tool-output-files.ts';

/** With these calls the machine of an agent asks for what it lacks: what was said before in the chat, and a file of a message. */
export const CHAT_CALL = 'agent.chat';
export const FILE_CALL = 'agent.file';

/** A file of a message, without what is in it. */
const FileOfMessageSchema = AttachmentRecordSchema.pick({ id: true, name: true, mimeType: true, sizeBytes: true, storedAs: true, keptBeside: true });
export type FileOfMessage = z.infer<typeof FileOfMessageSchema>;

export const MessageToAgentSchema = z.object({ messageId: z.string().min(1), content: z.string(), files: z.array(FileOfMessageSchema) });
export type MessageToAgent = z.infer<typeof MessageToAgentSchema>;

/** What was said before this message, in the chat of the agent that works on this job. */
export const ChatWantedSchema = z.object({ jobId: z.string().min(1), before: z.string().min(1) });
export const ChatSchema = z.array(MessageToAgentSchema.extend({ role: z.enum(['user', 'assistant']), createdAt: z.number() }));

export const FileWantedSchema = z.object({
  jobId: z.string().min(1),
  messageId: z.string().min(1),
  fileId: z.string().min(1),
  offset: z.number().int().nonnegative(),
});
export const FilePieceThereSchema = z.object({
  dataBase64: z.string(),
  nextOffset: z.number().int().positive().optional(),
  /** Of the whole file. */
  sizeBytes: z.number().int().nonnegative(),
});

/** What an agent works with. */
export const WorksWithSchema = ChosenSchema.extend({
  driverId: DriverIdSchema,
  model: z.string().optional(),
  options: z.array(OptionValueSchema).optional(),
  permissionMode: PermissionModeSchema,
  autonomyLevel: AutonomyLevelSchema,
});
export type WorksWith = z.infer<typeof WorksWithSchema>;

/** Which program answers for an agent, and with which model. */
export const ProgramOfAgentSchema = WorksWithSchema.pick({ driverId: true, model: true, options: true, acpAgentId: true });
export type ProgramOfAgent = z.infer<typeof ProgramOfAgentSchema>;

export const programOf = (daemon: Parameters<typeof chosenFor>[0], { id, driverId, model, options }: SessionRecord): ProgramOfAgent => {
  const { acpAgentId } = chosenFor(daemon, id);
  return { driverId, ...(model ? { model } : {}), ...(options?.length ? { options } : {}), ...(acpAgentId ? { acpAgentId } : {}) };
};

export const isSameProgram = (one: ProgramOfAgent, other: ProgramOfAgent): boolean =>
  Bun.deepEquals([one.driverId, one.model, one.options, one.acpAgentId], [other.driverId, other.model, other.options, other.acpAgentId]);

const AboutSchema = z.object({
  nodeId: z.string(),
  /** What that machine was called then. */
  name: z.string(),
  /** The project there. */
  projectId: z.string(),
  /** The one the chat was in. When it is moved to another one, the agent goes on in the folder of that one, which is here. */
  projectHere: z.string(),
  /** False for a project that this machine doesn't have: the chat then belongs to the assistant's own folder. */
  isProjectHere: z.boolean(),
  /** The messages here that the agent got for it, the newest at the end. */
  messageIds: z.array(z.string()).min(1),
  with: WorksWithSchema,
  /** It has the program and the model of that machine, which has not said yet what these are. */
  isOwnProgram: z.boolean().optional(),
  /** That machine was not linked with this one any more when the link was turned off here. */
  isRemoved: z.boolean().optional(),
});
type About = z.infer<typeof AboutSchema>;

/** One piece of work that an agent of this machine had on another one. */
export interface WorkElsewhere extends About {
  readonly jobId: string;
  readonly sessionId: string;
}

interface WorkRow {
  readonly job_id: string;
  readonly session_id: string;
  readonly about_json: string;
}

/** A piece of work of the agent as far as the chat still has it: its message, and `reply` as the last of its replies. */
export const PlaceInWorkSchema = z.object({
  jobId: z.string().min(1),
  reply: z.number().int().nonnegative().optional(),
  /** Something that came after that was taken out of the chat. */
  isBack: z.boolean(),
});
export type PlaceInWork = z.infer<typeof PlaceInWorkSchema>;

/** Where in its work an agent goes on. */
export interface GoesOnFrom {
  readonly work: WorkElsewhere;
  /** At the first of these that its machine knows; none when the chat has nothing of its work any more. */
  readonly places: readonly PlaceInWork[];
  /** What was written to it since its last reply that arrived here. */
  readonly since: readonly MessageRecord[];
}

/** What an agent goes on with. */
export interface MoreWork {
  readonly sessionId: string;
  /** Usually one. Those that reached it too late are several, and it gets them as one. */
  readonly messages: readonly MessageRecord[];
  readonly turnId: string;
  readonly by: SentBy;
  /** The user wrote it themselves, whenever that was. */
  readonly isByUser: boolean;
  readonly from: GoesOnFrom;
}

interface Link {
  readonly svc: ClusterService;
  readonly begin: (more: MoreWork) => void;
}

/** What the messages in the queue of a chat wait for. */
export interface Awaited {
  readonly nodeId: string;
  readonly name: string;
  /** For an agent of the assistant: that machine is being turned on. Gives why it can't be. */
  readonly called?: Promise<string | undefined> | undefined;
}

/** That machine is not one of the linked ones any more, or this one has left them. */
export const isRemoved = ({ group }: Pick<ClusterService, 'group'>, nodeId: string): boolean =>
  group.isMemberRevoked(nodeId) || group.isMemberRevoked(group.nodeId) || !group.getStatus().inGroup;

const hasNothing = (message: MessageRecord): boolean => writtenOf(message).trim() === '' && (message.tools?.length ?? 0) === 0;

export const toAgent = ({ id, content, attachments = [] }: MessageRecord): MessageToAgent => ({
  messageId: id,
  content,
  files: attachments.map((file) => FileOfMessageSchema.parse(file)),
});

export class ChatsElsewhere implements TurnsElsewhere {
  /** Whether there has been any such work, so that everybody else pays nothing for this. */
  private hasAny: boolean | undefined;
  /** Missing while the link to the other machines is off. */
  private link: Link | undefined;
  private readonly waiting = new Map<string, Awaited>();
  /** The messages that the user wrote themselves and that no other machine has yet. */
  private readonly byUser = new Set<string>();
  private stopWatching: (() => void) | undefined;

  constructor(private readonly getDaemon: () => ClusterBridgeDaemonPort) {}

  /** The link is on. */
  connect(link: Link): void {
    this.link = link;
    this.noteRemoved(link);
    this.look();
    for (const sessionId of this.waiting.keys()) {
      this.show(sessionId);
      this.wakeFor(sessionId);
    }
  }

  /** The link was turned off, or GoodVibes ends. */
  disconnect(): void {
    const { link } = this;
    this.link = undefined;
    if (!link || this.isClosing()) return;
    this.noteRemoved(link);
    for (const sessionId of this.waiting.keys()) this.show(sessionId);
  }

  // ---------------------------------------------------------------------------
  // What is kept of it
  // ---------------------------------------------------------------------------

  note({ jobId, sessionId, ...about }: WorkElsewhere): void {
    this.hasAny = true;
    this.db.query('INSERT OR REPLACE INTO daemon_agents_elsewhere (job_id, session_id, about_json) VALUES (?, ?, ?)')
      .run(jobId, sessionId, JSON.stringify(about satisfies About));
  }

  /** The program and the model with which the agent works there. Gives what was known of them before, and nothing when that is the same. */
  noteProgram(jobId: string, program: ProgramOfAgent): ProgramOfAgent | undefined {
    const work = this.work(jobId);
    if (!work) return undefined;
    const { jobId: _job, sessionId: _session, isOwnProgram, with: before, ...about } = work;
    const isSame = isSameProgram(before, program);
    if (isSame && !isOwnProgram) return undefined;
    const { driverId: _driver, model: _model, options: _options, acpAgentId: _agent, ...rest } = before;
    this.db.query('UPDATE daemon_agents_elsewhere SET about_json = ? WHERE job_id = ?')
      .run(JSON.stringify({ ...about, with: { ...rest, ...program } } satisfies About), jobId);
    return isSame ? undefined : before;
  }

  /** A reply of the agent is in its chat here. */
  noteReply(jobId: string, reply: number, turnId: string): void {
    this.db.query('INSERT OR REPLACE INTO daemon_replies_elsewhere (job_id, reply, turn_id) VALUES (?, ?, ?)').run(jobId, reply, turnId);
  }

  work(jobId: string): WorkElsewhere | undefined {
    return this.worksWhere('job_id', jobId)[0];
  }

  /** In the order in which it was given away. */
  private worksWhere(column: 'job_id' | 'session_id', id: string): WorkElsewhere[] {
    return this.db.query<WorkRow, [string]>(`SELECT job_id, session_id, about_json FROM daemon_agents_elsewhere WHERE ${column} = ? ORDER BY rowid`).all(id)
      .map(({ job_id, session_id, about_json }) => ({ jobId: job_id, sessionId: session_id, ...AboutSchema.parse(JSON.parse(about_json)) }));
  }

  private hasWork(): boolean {
    this.hasAny ??= this.db.query('SELECT 1 FROM daemon_agents_elsewhere LIMIT 1').get() !== null;
    return this.hasAny;
  }

  /** While the link is off nobody can say any more which machines belong to it. */
  private noteRemoved({ svc }: Link): void {
    if (!this.hasWork()) return;
    const nodes = this.db.query<{ node_id: string }, []>("SELECT DISTINCT json_extract(about_json, '$.nodeId') AS node_id FROM daemon_agents_elsewhere").all();
    const set = this.db.query(`
      UPDATE daemon_agents_elsewhere SET about_json = json_set(about_json, '$.isRemoved', json(?1))
      WHERE json_extract(about_json, '$.nodeId') = ?2 AND COALESCE(json_extract(about_json, '$.isRemoved'), 0) != json_extract(?1, '$')
    `);
    for (const { node_id } of nodes) set.run(String(isRemoved(svc, node_id)), node_id);
  }

  // ---------------------------------------------------------------------------
  // Where a chat goes on
  // ---------------------------------------------------------------------------

  placeOf(sessionId: string, after?: string | null): PlaceOfTurn {
    const from = this.goesOnFrom(sessionId, after);
    if (!from) return HERE;
    const { nodeId, isProjectHere } = from.work;
    const svc = this.link?.svc;
    if (nodeId === svc?.group.nodeId) return HERE;
    if (svc ? isRemoved(svc, nodeId) : from.work.isRemoved) {
      const what = `${this.nameOf(from.work)} is not linked with this machine any more`;
      return isProjectHere ? { at: 'here', note: `${what}, so the agent goes on here.` }
        : { at: 'nowhere', why: `This agent can't go on: ${what}, and its project is only there.` };
    }
    return { at: svc?.isPeerReachableOnMesh(nodeId) ? 'there' : 'later' };
  }

  /** The other machine that its agent works on, or goes on on; undefined when that is this one. */
  machineOf(sessionId: string): { readonly nodeId: string; readonly name: string } | undefined {
    const { at } = this.placeOf(sessionId);
    const work = at === 'there' || at === 'later' ? this.goesOnFrom(sessionId)?.work : undefined;
    return work && { nodeId: work.nodeId, name: this.nameOf(work) };
  }

  /** Whether this machine has nothing to do with the next message of the chat but to pass it on. */
  goesOnElsewhere(sessionId: string): boolean {
    return this.placeOf(sessionId).at !== 'here';
  }

  begin(message: MessageForElsewhere, by: SentBy): string | undefined {
    this.waitsNoMore(message.sessionId);
    try {
      return this.goOnWith([message], message.turnId, by) ? undefined : 'The link to the other machines was just turned off.';
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /** Has the agent of a chat go on with messages that are in it already. False when it can't be given to another machine. */
  goOnWith(messages: readonly MessageRecord[], turnId: string, by: SentBy): boolean {
    const [message] = messages;
    const from = message && this.goesOnFrom(message.sessionId);
    if (!from || !this.link) return false;
    const ids = new Set(messages.map(({ id }) => id));
    const isByUser = messages.some(({ id }) => this.isByUser(id));
    for (const id of ids) this.byUser.delete(id);
    this.link.begin({ sessionId: message.sessionId, messages, turnId, by, isByUser, from: { ...from, since: from.since.filter(({ id }) => !ids.has(id)) } });
    return true;
  }

  /** The user writes the message with this id. To be called before it is sent. */
  noteByUser(sessionId: string, messageId: string): void {
    if (this.goesOnElsewhere(sessionId)) this.byUser.add(messageId);
  }

  isByUser(messageId: string): boolean {
    return this.byUser.has(messageId);
  }

  /** The work that a message at this place goes on from. Undefined when the last reply before it was written here. */
  private goesOnFrom(sessionId: string, after?: string | null): GoesOnFrom | undefined {
    if (!this.hasWork()) return undefined;
    const session = this.sink.getSession(sessionId);
    if (!session) return undefined;
    const own = this.worksWhere('session_id', sessionId);
    const isCopy = !session.agent && session.parentSessionId !== undefined;
    if (own.length === 0 && !isCopy) return undefined;
    const since: MessageRecord[] = [];
    let arrived: { readonly work: WorkElsewhere; readonly reply: number } | undefined;
    for (const message of this.messagesBefore(sessionId, after)) {
      if (message.role === 'user') since.unshift(message);
      if (message.role !== 'assistant' || message.unasked) continue;
      arrived = this.replyIn(message);
      if (arrived) break;
      // One that only says why it did not begin says nothing of where.
      if (!hasNothing(message)) return undefined;
    }
    const inChat = new Set(since.map(({ id }) => id));
    const isInChat = ({ messageIds }: WorkElsewhere): boolean => inChat.has(messageIds.at(-1)!);
    const placeIn = ({ jobId, sessionId: of }: WorkElsewhere, reply?: number): PlaceInWork => ({
      jobId,
      ...(reply === undefined ? {} : { reply }),
      isBack: of === sessionId
        && (!own.slice(own.findIndex((work) => work.jobId === jobId) + 1).every(isInChat) || (this.lastReplyOf(jobId) ?? -1) > (reply ?? -1)),
    });
    const begun = own.filter(isInChat).reverse();
    const work = begun[0] ?? arrived?.work ?? own.at(-1) ?? this.workOfSource(sessionId);
    if (work?.projectHere !== session.projectId) return undefined;
    return {
      work,
      places: [
        ...begun.filter(({ nodeId }) => nodeId === work.nodeId).map((one) => placeIn(one)),
        ...(arrived?.work.nodeId === work.nodeId ? [placeIn(arrived.work, arrived.reply)] : []),
      ],
      since,
    };
  }

  /** The work that this message of the chat has gone along with. */
  jobsWith({ id, sessionId }: MessageRecord): readonly string[] {
    return this.worksWhere('session_id', sessionId).filter(({ messageIds }) => messageIds.includes(id)).map(({ jobId }) => jobId);
  }

  /** The work of an agent that this message shows. */
  private replyIn(message: MessageRecord): { readonly work: WorkElsewhere; readonly reply: number } | undefined {
    const named = replyOf(message.id);
    if (named) {
      const work = this.work(named.jobId);
      const hasArrived = !hasNothing(message)
        || this.db.query('SELECT 1 FROM daemon_replies_elsewhere WHERE job_id = ? AND reply = ?').get(named.jobId, named.reply) !== null;
      return work && hasArrived ? { work, reply: named.reply } : undefined;
    }
    const { sessionId, turnId } = message;
    if (turnId === undefined) return undefined;
    // In a copy of the chat.
    const replies = this.db.query<{ job_id: string; reply: number }, [string]>(
      'SELECT job_id, reply FROM daemon_replies_elsewhere WHERE turn_id = ? ORDER BY job_id, reply',
    ).all(turnId);
    if (replies.length === 0) return undefined;
    const at = this.sink.partsOfReply(sessionId, turnId).findIndex(({ id }) => id === message.id);
    const found = replies[Math.max(at, 0)] ?? replies.at(-1)!;
    const work = this.work(found.job_id);
    return work && { work, reply: found.reply };
  }

  private lastReplyOf(jobId: string): number | undefined {
    return this.db.query<{ last: number | null }, [string]>('SELECT MAX(reply) AS last FROM daemon_replies_elsewhere WHERE job_id = ?').get(jobId)?.last ?? undefined;
  }

  /** Of the chat that this one is a copy of, or of the one that is a copy of. */
  private workOfSource(sessionId: string): WorkElsewhere | undefined {
    for (let chat = this.sink.getSession(sessionId); chat && !chat.agent && chat.parentSessionId !== undefined; chat = this.sink.getSession(chat.parentSessionId)) {
      const works = this.worksWhere('session_id', chat.parentSessionId);
      if (works.length > 0) return works.at(-1);
    }
    return undefined;
  }

  /** The messages before that place, the newest first. */
  private messagesBefore(sessionId: string, after: string | null | undefined): readonly MessageRecord[] {
    if (after === null) return [];
    const shown = this.sink.listMessages(sessionId);
    if (after === undefined) return shown.toReversed();
    const at = shown.findIndex(({ id }) => id === after);
    if (at >= 0) return shown.slice(0, at + 1).toReversed();
    // On a branch that is not shown now.
    const line: MessageRecord[] = [];
    for (let message = this.sink.getMessage(after); message?.sessionId === sessionId; message = message.parentId === undefined ? undefined : this.sink.getMessage(message.parentId)) {
      line.push(message);
    }
    return line;
  }

  // ---------------------------------------------------------------------------
  // What its machine asks for
  // ---------------------------------------------------------------------------

  /** For a machine that has nothing of the chat any more. */
  chatFor(raw: unknown, nodeId: string): z.infer<typeof ChatSchema> {
    const { jobId, before } = ChatWantedSchema.parse(raw);
    const shown = this.sink.listMessages(this.workFor(jobId, nodeId).sessionId);
    return shown.slice(0, Math.max(shown.findIndex(({ id }) => id === before), 0)).flatMap((message) => {
      const { role, createdAt } = message;
      const said = { ...toAgent(message), content: writtenOf(message) };
      return role === 'system' || (!said.content.trim() && said.files.length === 0) ? [] : [{ ...said, role, createdAt }];
    });
  }

  /** A piece of a file that goes with a message to the agent. A small one comes whole. */
  async fileFor(raw: unknown, nodeId: string): Promise<z.infer<typeof FilePieceThereSchema>> {
    const { jobId, messageId, fileId, offset } = FileWantedSchema.parse(raw);
    const { sessionId } = this.workFor(jobId, nodeId);
    const message = this.sink.getMessage(messageId);
    const file: AttachmentRecord | undefined = message?.sessionId === sessionId ? message.attachments?.find(({ id }) => id === fileId) : undefined;
    const { dataBase64, storedAs } = file ?? {};
    if (dataBase64 !== undefined) return { dataBase64, sizeBytes: Buffer.byteLength(dataBase64, 'base64') };
    const path = storedAs === undefined ? undefined : heldFilePath(this.getDaemon().dataDir, sessionId, storedAs);
    if (path === undefined) throw new Error(`"${file?.name ?? 'A file of the message'}" is not there any more on the machine it was sent from.`);
    return { ...await readPieceAt(path, offset), sizeBytes: statSync(path).size };
  }

  private workFor(jobId: string, nodeId: string): WorkElsewhere {
    const work = this.work(jobId);
    if (work?.nodeId !== nodeId) throw new Error('This work is not known here.');
    return work;
  }

  // ---------------------------------------------------------------------------
  // What waits for a machine
  // ---------------------------------------------------------------------------

  waits(sessionId: string): void {
    const work = this.goesOnFrom(sessionId, this.placeInQueue(sessionId))?.work;
    if (!work || this.waiting.get(sessionId)?.nodeId === work.nodeId) return;
    this.waiting.set(sessionId, { nodeId: work.nodeId, name: this.nameOf(work) });
    this.watch();
    this.show(sessionId);
    this.wakeFor(sessionId);
  }

  /** The machine of an agent of the assistant is turned on, as for new work. */
  private wakeFor(sessionId: string): void {
    const awaited = this.waiting.get(sessionId);
    const { live, sink } = this.getDaemon();
    if (!awaited || awaited.called || !this.link || !live.assistantHandoff?.whoAsks(sessionId)) return;
    const title = sink.getSession(sessionId)?.title ?? '';
    const { nodeId } = awaited;
    const called = live.assistantHandoff.callFor(awaited, title, () => this.waiting.get(sessionId)?.nodeId === nodeId)
      .catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    this.waiting.set(sessionId, { ...awaited, called });
  }

  /** What the messages in the queue of this chat wait for; undefined when they wait for no machine. */
  awaitedBy(sessionId: string): (Awaited & { readonly isLinkOff: boolean }) | undefined {
    const awaited = this.waiting.get(sessionId);
    return awaited && { ...awaited, isLinkOff: !this.link };
  }

  /** Waits for that machine as long as its link may only have broken off for a moment. False when the messages wait on. */
  async untilSent(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const awaited = this.waiting.get(sessionId);
    if (!awaited) return true;
    await orAborted(this.link?.svc.lookForPeer(awaited.nodeId) ?? Promise.resolve(), signal).catch(() => {});
    this.look();
    return !this.waiting.has(sessionId);
  }

  /** What the chat says about it. */
  lineOf(sessionId: string): string | undefined {
    const awaited = this.waiting.get(sessionId);
    return awaited && `The next message goes to ${awaited.name} ${this.link ? 'as soon as it can be reached' : 'when the link to the other machines is on'}`;
  }

  /** The other machines may have changed: what waited for one that can be reached now goes there, and what can't go there any more goes on. */
  look(): void {
    if (this.isClosing()) return;
    for (const sessionId of [...this.waiting.keys()]) {
      if (this.placeOf(sessionId, this.placeInQueue(sessionId)).at !== 'later') this.getDaemon().engine.drainSessionQueue(sessionId);
    }
  }

  /** The first in the queue can go out on another branch of the chat. */
  private placeInQueue(sessionId: string): string | null | undefined {
    const next = this.sink.listQueued(sessionId)[0]?.beginsBranch;
    return next && (next.after ?? null);
  }

  private show(sessionId: string): void {
    this.getDaemon().programActivities.showElsewhere(sessionId, this.lineOf(sessionId));
  }

  private waitsNoMore(sessionId: string): void {
    if (!this.waiting.delete(sessionId)) return;
    this.show(sessionId);
    if (this.waiting.size > 0) return;
    this.stopWatching?.();
    this.stopWatching = undefined;
  }

  /** The user can take the message out again, and the chat can be moved to another project or deleted. */
  private watch(): void {
    this.stopWatching ??= this.sink.subscribe(({ event }) => {
      if (event.type === 'session.updated' && event.leftProjectId !== undefined && this.waiting.has(event.session.id)) queueMicrotask(() => { this.look(); });
      const sessionId = event.type === 'queue.dequeued' || event.type === 'queue.deleted' || event.type === 'session.deleted' ? event.sessionId
        : event.type === 'session.updated' && event.session.status === 'closed' ? event.session.id : undefined;
      if (sessionId === undefined || !this.waiting.has(sessionId)) return;
      queueMicrotask(() => {
        if (this.isClosing()) return;
        if (event.type !== 'queue.deleted' || this.sink.listQueued(sessionId).length === 0) this.waitsNoMore(sessionId);
      });
    });
  }

  private nameOf({ nodeId, name }: WorkElsewhere): string {
    const known = this.link && machineName(this.link.svc, nodeId);
    return known === undefined || known === nodeId ? name : known;
  }

  private isClosing(): boolean {
    const { live, sink } = this.getDaemon();
    return live.daemonStopped || sink.isClosed();
  }

  private get sink(): ClusterBridgeDaemonPort['sink'] {
    return this.getDaemon().sink;
  }

  private get db(): ClusterBridgeDaemonPort['sink']['db'] {
    return this.sink.db;
  }
}
