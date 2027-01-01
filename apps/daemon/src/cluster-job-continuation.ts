/**
 * An agent of another machine has ended here and gets more to do. It goes on in the session it had, which knows everything
 * so far, or in a new one with what was said when that is gone.
 */
import { randomUUID } from 'node:crypto';
import { OptionValueSchema, type AttachmentRecord, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import type { ClusterJobLeaseManager, JobClaimFrame } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import { storedFiles } from './file-upload-chunks.ts';
import { addOnTheWay, dropOnTheWay, giveToSession, pathOnTheWay } from './chat-transfer-files.ts';
import {
  CHAT_CALL, ChatSchema, FILE_CALL, FilePieceThereSchema, MessageToAgentSchema, PlaceInWorkSchema, type FileOfMessage, type MessageToAgent,
} from './remote-agent-chats.ts';
import type { ClusterBridgeDaemonPort } from './cluster-bridges.ts';
import { MORE_WORK } from './cluster-outgoing-jobs.ts';

/** The name of such a job. */
export const GO_ON = 'delegate.goOn';

/** With what an agent is to work. Without `driverId` it has the program and the model that this machine uses. */
export const ProgramSchema = z.object({
  driverId: z.string().optional(),
  model: z.string().optional(),
  options: z.array(OptionValueSchema).optional(),
  acpAgentId: z.string().optional(),
});
export type Program = z.infer<typeof ProgramSchema>;

export const GoOnSchema = ProgramSchema.extend({
  depth: z.number().optional(),
  /** The turn that its reply is to have. */
  turnId: z.string().min(1),
  by: z.object({ explicitOwnerTurn: z.boolean(), beganByItself: z.boolean() }),
  /** The user wrote it themselves, so it can be the code that a bank wants from them. */
  isByUser: z.boolean(),
  /** Where it goes on: at the first one that is known here. */
  places: z.array(PlaceInWorkSchema),
  /** What was written to it since its last reply that arrived there, with the jobs it has gone along with. */
  since: z.array(MessageToAgentSchema.extend({ jobIds: z.array(z.string()) })),
  messages: z.array(MessageToAgentSchema).min(1),
  /** What was changed for the agent since its last work: `isChosen` is its effort and its instructions, which `startedFrom` has. */
  changed: z.object({ isProgram: z.boolean(), isLevel: z.boolean(), isChosen: z.boolean() }),
});
export type GoOn = z.infer<typeof GoOnSchema>;

const TASK = 'rtask_';
/** The message here with which an agent goes on for this job. The first one it had begins its session. */
export const taskId = (jobId: string): string => `${TASK}${jobId}`;

/** Where in its session here the work on a job stands, up to the next job. */
function rangeOf(messages: readonly MessageRecord[], jobId: string): readonly [from: number, to: number] {
  const from = jobId.startsWith(MORE_WORK) ? messages.findIndex(({ id }) => id === taskId(jobId)) : 0;
  if (from < 0) return [messages.length, messages.length];
  const next = messages.findIndex(({ id }, at) => at > from && id.startsWith(TASK));
  return [from, next < 0 ? messages.length : next];
}

export const messagesOfJob = (messages: readonly MessageRecord[], jobId: string): MessageRecord[] => messages.slice(...rangeOf(messages, jobId));

/** Its session here, and how it goes on from there. */
interface Before {
  readonly session: SessionRecord;
  /** It goes on in a copy: this session belongs to another chat, was closed, or has gone further than the agent is to know. */
  readonly copy?: { readonly upToMessageId?: string | undefined } | undefined;
  /** What it knows already of the messages that were written to it. */
  readonly knows: (message: GoOn['since'][number]) => boolean;
}

export interface ReadyToGoOn {
  readonly session: SessionRecord;
  /** The session was made for this, and holds the agent to nothing yet. */
  readonly isNew: boolean;
  readonly prompt: string;
  readonly files: readonly AttachmentRecord[];
}

interface Port {
  readonly daemon: Pick<ClusterBridgeDaemonPort, 'sink' | 'engine' | 'registry' | 'dataDir'>;
  readonly leases: Pick<ClusterJobLeaseManager, 'workerJob'>;
  /** Has the machine that sent the job do something, and waits as long as that one can't be reached. */
  readonly ask: (name: string, params: unknown) => Promise<unknown>;
  /** Whether nobody is at work in this session. */
  readonly isFree: (session: SessionRecord) => boolean;
  /** Settles when that may be otherwise. */
  readonly untilChanged: (sessionId: string) => Promise<void>;
  /** Undefined when the job was stopped meanwhile. */
  readonly makeSession: () => Promise<SessionRecord | undefined>;
  /** Keeps which session was made for the job, so that a restart makes no second one. */
  readonly noteMade: (sessionId: string) => void;
}

export class GoesOnHere {
  /** What has come of the files, by message and file: null for one that is not there any more. */
  private readonly files = new Map<string, AttachmentRecord | null>();
  private history: z.infer<typeof ChatSchema> | undefined;
  private isProgramSet = false;

  constructor(private readonly port: Port, private readonly frame: JobClaimFrame, private readonly asked: GoOn) {}

  /**
   * Makes everything ready and then has the agent begin, at once. Each step can take a while in which all may have changed,
   * so after each of them it looks from the start at what is still missing.
   * @param made the session that was made for the job before a restart
   */
  async begin(made: string | undefined, isOver: () => boolean, goOn: (ready: ReadyToGoOn) => void): Promise<void> {
    const { port, asked } = this;
    const { sink } = port.daemon;
    let madeId = made;
    let given: { readonly sessionId: string; readonly files: readonly AttachmentRecord[] } | undefined;
    while (!isOver()) {
      const before = this.before();
      const own = madeId === undefined ? undefined : sink.getSession(madeId);
      const session = own?.status === 'closed' ? undefined : own ?? (before?.copy ? undefined : before?.session);
      if (session && !port.isFree(session)) {
        await port.untilChanged(session.id);
        continue;
      }
      const earlier = asked.since.filter((message) => !before?.knows(message));
      const messages = [...earlier, ...asked.messages];
      if (await this.fetchNext(earlier, true) || await this.fetchNext(asked.messages, false)) continue;
      const isWithout = !before && (!session || !sink.lastMessage(session.id));
      if (isWithout && !this.history) {
        this.history = ChatSchema.parse(await port.ask(CHAT_CALL, { jobId: this.frame.jobId, before: asked.messages[0]!.messageId }));
        continue;
      }
      if (isWithout && await this.fetchNext(this.history ?? [], true)) continue;
      if (!session) {
        madeId = before ? await this.copyOf(before) : (await port.makeSession())?.id;
        if (madeId !== undefined) port.noteMade(madeId);
        continue;
      }
      if (isWithout && this.history?.length) {
        await this.putHistory(session, this.history);
        continue;
      }
      if (asked.changed.isProgram && before && !this.isProgramSet) {
        this.isProgramSet = true;
        await this.changeProgram(session);
        continue;
      }
      if (given?.sessionId !== session.id) {
        given = { sessionId: session.id, files: await this.give(session.id, messages) };
        continue;
      }
      goOn({
        session,
        isNew: !before,
        prompt: messages.map((message) => this.textOf(message)).filter(Boolean).join('\n\n'),
        files: given.files,
      });
      break;
    }
    const { dataDir } = port.daemon;
    await dropOnTheWay(dataDir, [...this.files.values()].flatMap((file) => file?.storedAs ?? [])).catch(() => {});
  }

  /** The session of the agent that is still here. */
  private before(): Before | undefined {
    const { daemon: { sink }, leases } = this.port;
    for (const { jobId, reply, isBack } of this.asked.places) {
      const work = leases.workerJob(jobId);
      const session = work?.ownerNodeId === this.frame.ownerNodeId ? sink.getSession(work.sessionId) : undefined;
      if (!work || !session) continue;
      const messages = sink.listMessages(session.id);
      const [from, to] = rangeOf(messages, jobId);
      const replies = messages.flatMap(({ role }, at) => (role === 'assistant' && at >= from && at < to ? [at] : []));
      const last = messages.length - 1;
      const place = (reply === undefined ? isBack ? from : undefined : replies[reply]) ?? last;
      // Without a reply that arrived there, the messages of this very work count too.
      const since = messages.slice(reply === undefined ? from : place + 1).filter(({ role }) => role === 'user');
      const wrote = new Set(this.asked.since.flatMap(({ messageId, jobIds }) => [messageId, ...jobIds.map(taskId)]));
      const isFurther = place < last && (isBack || since.some(({ id }) => /^r(?:task|steer)_/.test(id) && !wrote.has(id)));
      const isCopy = work.agentSessionId !== this.frame.sessionId;
      const isCut = place < last && (isFurther || isCopy);
      const known = new Set((isCut ? since.filter(({ id }) => messages.findIndex((message) => message.id === id) <= place) : since).map(({ id }) => id));
      if (reply === undefined && from <= last) known.add(taskId(jobId));
      return {
        session,
        ...(isCut || isCopy || session.status === 'closed' ? { copy: isCut ? { upToMessageId: messages[place]!.id } : {} } : {}),
        knows: ({ messageId, jobIds }) => known.has(messageId) || jobIds.some((id) => known.has(taskId(id))),
      };
    }
    return undefined;
  }

  /** Fetches the next file of these messages that is still missing; false when there is none. */
  private async fetchNext(messages: readonly MessageToAgent[], mayBeGone: boolean): Promise<boolean> {
    for (const { messageId, files } of messages) {
      for (const file of files) {
        const key = keyOf(messageId, file);
        if (this.files.has(key)) continue;
        this.files.set(key, await this.fetch(messageId, file).catch((err: unknown) => {
          if (mayBeGone) return null;
          throw err;
        }));
        return true;
      }
    }
    return false;
  }

  /** A large file comes in pieces, and goes on where it was when it broke off. */
  private async fetch(messageId: string, file: FileOfMessage): Promise<AttachmentRecord> {
    const { dataDir } = this.port.daemon;
    const { id: fileId, name, storedAs } = file;
    for (let offset = 0; storedAs === undefined || pathOnTheWay(dataDir, storedAs) === undefined;) {
      const { dataBase64, sizeBytes } = FilePieceThereSchema.parse(await this.port.ask(FILE_CALL, { jobId: this.frame.jobId, messageId, fileId, offset }));
      if (storedAs === undefined) return { ...file, dataBase64 };
      const { received, sha256 } = await addOnTheWay(dataDir, { file: storedAs, name, sizeBytes, offset, dataBase64 });
      if (sha256 === undefined && received === offset) throw new Error(`"${name}" could not be fetched.`);
      offset = received;
    }
    return file;
  }

  private textOf({ messageId, content, files }: MessageToAgent): string {
    const gone = files.filter((file) => this.files.get(keyOf(messageId, file)) === null);
    return [content.trim(), ...gone.map(({ name }) => `(With "${name}", which is not there any more.)`)].filter(Boolean).join('\n\n');
  }

  /** The files of these messages, as the session has them. */
  private async give(sessionId: string, messages: readonly MessageToAgent[]): Promise<readonly AttachmentRecord[]> {
    const { dataDir } = this.port.daemon;
    const files = messages.flatMap((message) => message.files.flatMap((file) => this.files.get(keyOf(message.messageId, file)) ?? []));
    for (const { storedAs } of files) if (storedAs !== undefined) await giveToSession(dataDir, sessionId, storedAs);
    return await storedFiles(dataDir, sessionId, files, true) ?? [];
  }

  /** What was said before, for a session that begins with it. */
  private async putHistory({ id: sessionId, driverId }: SessionRecord, history: z.infer<typeof ChatSchema>): Promise<void> {
    const { sink } = this.port.daemon;
    const messages: MessageRecord[] = [];
    for (const message of history) {
      const files = await this.give(sessionId, [message]);
      messages.push({
        id: randomUUID(),
        sessionId,
        role: message.role,
        content: this.textOf(message),
        driverId,
        deliveryState: 'sent',
        ...(files.length > 0 ? { attachments: [...files] } : {}),
        createdAt: message.createdAt,
        updatedAt: message.createdAt,
      });
    }
    // The clocks of two machines differ, and what comes next stands below it.
    const now = Date.now();
    sink.commit(messages.map((message, at) => {
      const createdAt = Math.min(message.createdAt, now - messages.length + at);
      return { event: { type: 'message.upserted' as const, message: { ...message, createdAt, updatedAt: createdAt } }, sessionId };
    }));
  }

  private async copyOf({ session, copy }: Before): Promise<string> {
    const { title } = z.object({ title: z.string().optional() }).parse(this.frame.params);
    const copied = await this.invoke('session.fork', { sessionId: session.id, ...(title ? { title } : {}), ...copy });
    return z.object({ id: z.string() }).parse(copied).id;
  }

  /** The program, the model and what is set for that were changed on the machine that sent the job. */
  private async changeProgram({ id: sessionId, driverId: before }: SessionRecord): Promise<void> {
    const { driverId = before, model, options = [], acpAgentId } = this.asked;
    await this.invoke('session.update', { sessionId, driverId, acpAgentId: acpAgentId ?? null, model: model ?? null });
    // It was chosen for this chat alone, so new chats on this machine don't begin with it.
    this.port.daemon.engine.updateSession(sessionId, { options });
  }

  private async invoke(method: string, params: unknown): Promise<unknown> {
    const answer = await this.port.daemon.registry.invoke(method, params);
    if (!answer.ok) throw new Error(answer.message);
    return answer.result;
  }
}

const keyOf = (messageId: string, { id }: FileOfMessage): string => `${messageId}\0${id}`;
