/**
 * The conversations an ACP agent has stored. It names them, and hands one over by opening it: what was
 * said in it comes once more as reports, without times.
 */
import { basename, isAbsolute } from 'node:path';
import { titleFrom, unrefTimer, type AttachmentRecord, type ProgramConversation } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  CannotListConversationsError,
  createStderrRingBuffer,
  describeTaskList,
  drainStream,
  NdjsonLineBuffer,
  ProgramSignInNeededError,
  PROGRAM_STOP_GRACE_MS,
  readTaskList,
  sanitizeDriverErrorText,
  storedAttachment,
  StoredMessages,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { stopChildGracefully } from '@goodvibes/sandbox';
import type { AcpSubprocessLike } from './index.ts';
import {
  ACP_AUTH_REQUIRED_CODE,
  ACP_CHILD_FORCED_EXIT_MS,
  ACP_HANDSHAKE_TIMEOUT_MS,
  acpInitializeParams,
  AcpRequestError,
  asRecord,
  extractAcpPlainText,
  messageChunkText,
} from './protocol.ts';
import { answerFromVersion2, ReportsFromVersion2, requestToVersion2, setupFromVersion2, speaksVersion2 } from './protocol-v2.ts';
import { acpFinalStatus, acpToolOutput, mergeAcpToolCall, type AcpToolCallState } from './tool-display.ts';

type Json = Readonly<Record<string, unknown>>;

/** The empty folder an agent is started in to see which models it has. */
export const MODEL_LIST_FOLDER = 'goodvibes-models-';
const LIST_TIMEOUT_MS = 30_000;
/** An agent can take long to read a conversation before it hands it over. */
export const ACP_REOPEN_TIMEOUT_MS = 90_000;
const REPLAY_LIMIT_MS = 2 * 60_000;
/** Some agents answer first and hand the conversation over after that. */
const REPLAY_QUIET_MS = 400;
const MAX_LINE_CHARS = 64 * 1024 * 1024;
const MAX_ID_CHARS = 1_024;
const MAX_FOLDER_CHARS = 4_096;
const UNKNOWN_METHOD_CODE = -32601;

const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const announces = (group: Json | null, what: string): boolean => group?.[what] === true || asRecord(group?.[what]) !== null;

export interface AskedAcpAgent {
  readonly program: AcpSubprocessLike;
  readonly name: string;
  readonly handshakeTimeoutMs?: number | undefined;
  /** The model a conversation is on, from the answer to its opening. */
  readonly currentModel: (setup: Record<string, unknown> | null) => string | undefined;
}

/** Asks an agent that was just started which conversations it has. It takes the agent over, and ends it. */
export async function openAcpConversations(asked: AskedAcpAgent): Promise<StoredConversations> {
  const agent = new AskedAgent(asked.program);
  try {
    const answer = await agent.begin(asked.handshakeTimeoutMs ?? ACP_HANDSHAKE_TIMEOUT_MS);
    const abilities = asRecord(answer?.['agentCapabilities']);
    const sessions = asRecord(abilities?.['sessionCapabilities']);
    if (!announces(sessions, 'list')) throw new CannotListConversationsError(`${asked.name} does not list its conversations for other programs.`);
    const isLoaded = abilities?.['loadSession'] === true;
    if (!isLoaded && !announces(sessions, 'resume')) {
      throw new CannotListConversationsError(`${asked.name} lists its conversations, but cannot open one again.`);
    }
    return new AcpStoredConversations(agent, asked, isLoaded, announces(sessions, 'delete'));
  } catch (err) {
    await agent.close();
    throw asSignIn(err, asked.name);
  }
}

function asSignIn(err: unknown, name: string): unknown {
  return err instanceof AcpRequestError && err.code === ACP_AUTH_REQUIRED_CODE ? new ProgramSignInNeededError(`${name} is not signed in.`) : err;
}

class AcpStoredConversations implements StoredConversations {
  readonly isWithoutHistory: boolean;
  readonly delete?: (conversation: { readonly id: string }) => Promise<void>;
  /** When each conversation was used last, which is all an agent tells of its times. */
  private readonly lastUsed = new Map<string, number>();

  constructor(
    private readonly agent: AskedAgent,
    private readonly asked: AskedAcpAgent,
    private readonly isLoaded: boolean,
    canDelete: boolean,
  ) {
    // In version 2 it is not announced whether an agent hands over what was said when it goes on.
    this.isWithoutHistory = !isLoaded && !agent.isVersion2;
    if (canDelete) this.delete = async ({ id }) => { await this.request('session/delete', { sessionId: id }, LIST_TIMEOUT_MS); };
  }

  async list({ cwd, cursor }: Parameters<StoredConversations['list']>[0]): Promise<StoredConversationPage> {
    const page = asRecord(await this.request('session/list', { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }, LIST_TIMEOUT_MS));
    const next = words(page?.['nextCursor']);
    return {
      conversations: (Array.isArray(page?.['sessions']) ? page['sessions'] : []).flatMap((entry: unknown) => {
        const row = this.row(asRecord(entry));
        return row && (!cwd || row.cwd === cwd) ? row : [];
      }),
      ...(next ? { cursor: next } : {}),
    };
  }

  private row(session: Json | null): ProgramConversation | undefined {
    const id = session?.['sessionId'];
    const cwd = session?.['cwd'];
    if (typeof id !== 'string' || !id.trim() || id.length > MAX_ID_CHARS) return undefined;
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.length > MAX_FOLDER_CHARS) return undefined;
    if (basename(cwd).startsWith(MODEL_LIST_FOLDER)) return undefined;
    const lastUsedAt = Date.parse(String(session?.['updatedAt'] ?? ''));
    if (Number.isFinite(lastUsedAt)) this.lastUsed.set(id, lastUsedAt);
    return { id, title: titleFrom(words(session?.['title']) ?? ''), cwd, ...(Number.isFinite(lastUsedAt) ? { lastUsedAt } : {}) };
  }

  async read({ id, cwd }: { readonly id: string; readonly cwd: string }): Promise<StoredConversation> {
    const replay = new Replay(cwd, this.lastUsed.get(id), this.agent.isVersion2 ? new ReportsFromVersion2() : undefined);
    const until = Date.now() + REPLAY_LIMIT_MS;
    this.agent.listen(id, (update) => replay.take(update));
    try {
      const setup = await this.request(this.isLoaded ? 'session/load' : 'session/resume', { sessionId: id, cwd, mcpServers: [] }, ACP_REOPEN_TIMEOUT_MS);
      for (let quiet = 0; !this.isWithoutHistory && quiet < REPLAY_QUIET_MS && Date.now() < until; quiet = Date.now() - replay.heardAt) {
        await new Promise<void>((done) => { unrefTimer(setTimeout(done, REPLAY_QUIET_MS - quiet)); });
      }
      const read = replay.finish(this.asked.currentModel(asRecord(this.agent.isVersion2 ? setupFromVersion2(setup) : setup)));
      return read.messages.length === 0 && !this.isLoaded ? { ...read, isWithoutHistory: true } : read;
    } finally {
      this.agent.listen(id, undefined);
    }
  }

  isOver(): boolean {
    return this.agent.isOver;
  }

  close(): Promise<void> {
    return this.agent.close();
  }

  private async request(method: string, params: Json, timeoutMs: number): Promise<unknown> {
    try {
      return await this.agent.request(method, params, timeoutMs);
    } catch (err) {
      if (err instanceof AcpRequestError && err.code === UNKNOWN_METHOD_CODE && method === 'session/list') {
        throw new CannotListConversationsError(`${this.asked.name} does not list its conversations for other programs.`);
      }
      throw asSignIn(err, this.asked.name);
    }
  }
}

/** Puts what an agent reports of a conversation back together. */
class Replay {
  heardAt = Date.now();
  private readonly said = new StoredMessages();
  private readonly calls = new Map<string, AcpToolCallState>();
  private request: { readonly messageId: unknown; readonly blocks: unknown[] } | undefined;
  private lastPiece: string | undefined;
  private title: string | undefined;
  private plan = 0;

  constructor(
    private readonly cwd: string,
    private readonly at: number | undefined,
    private readonly version2: ReportsFromVersion2 | undefined,
  ) {}

  take(update: Json): void {
    this.heardAt = Date.now();
    const kind = String(update['sessionUpdate']);
    if (kind === 'user_message_chunk' || kind === 'user_message') {
      const { messageId, content } = update;
      const blocks: readonly unknown[] = Array.isArray(content) ? content : [content];
      const isSame = this.request !== undefined && this.request.messageId === messageId;
      if (!isSame) this.endRequest();
      this.request ??= { messageId, blocks: [] };
      if (isSame && kind === 'user_message') this.request.blocks.length = 0;
      this.request.blocks.push(...blocks);
      return;
    }
    if (kind === 'session_info_update') {
      this.title = words(update['title']) ?? this.title;
      return;
    }
    this.endRequest();
    const report = this.version2 ? this.version2.translate(update) : update;
    if (!report) return;
    const shown = report['sessionUpdate'];
    if (shown === 'agent_message_chunk' || shown === 'agent_thought_chunk') this.piece(shown, messageChunkText(report), update['messageId']);
    else if (shown === 'tool_call' || shown === 'tool_call_update') this.call(report);
    else if (shown === 'plan') this.steps(report['entries']);
  }

  finish(model: string | undefined): StoredConversation {
    this.endRequest();
    return this.said.finish({ title: titleFrom(this.title ?? ''), model });
  }

  private endRequest(): void {
    const { request } = this;
    this.request = undefined;
    if (!request) return;
    this.lastPiece = undefined;
    this.plan += 1;
    const attached: AttachmentRecord[] = [];
    const text = request.blocks.map((entry, i) => {
      const block = asRecord(entry);
      if (block?.['type'] === 'image' || block?.['type'] === 'audio') {
        const file = storedAttachment(`${this.plan}-${i}`, String(block['type']), String(block['mimeType'] ?? ''), String(block['data'] ?? ''));
        if (file) attached.push(file);
        return '';
      }
      // A file that was named or handed along.
      const uri = words(block?.['uri']) ?? words(asRecord(block?.['resource'])?.['uri']);
      return uri ? `@${words(block?.['name']) ?? basename(uri)}` : messageChunkText({ content: entry });
    }).join('');
    this.said.user(text.replace(NOT_TYPED, '').trim(), this.at, attached);
  }

  private piece(kind: string, sent: string, messageId: unknown): void {
    const piece = `${kind} ${String(messageId)}`;
    const joins = this.lastPiece === piece;
    this.lastPiece = piece;
    const text = joins ? sent : sent.replace(/^\n+/, '');
    if (kind === 'agent_message_chunk') this.said.text(text, this.at, joins);
    else this.said.thinking(text, this.at, joins);
  }

  private call(update: Json): void {
    this.lastPiece = undefined;
    const callId = words(update['toolCallId']);
    if (!callId) return;
    const call = mergeAcpToolCall(this.calls.get(callId), update);
    this.calls.set(callId, call);
    if (!call.shown) return;
    this.said.call({ callId, toolName: call.kind ?? 'tool', label: call.label }, this.at);
    const status = acpFinalStatus(call.status);
    if (!status) return;
    const detail = words(extractAcpPlainText(update['error']) || extractAcpPlainText(call.content) || extractAcpPlainText(call.rawOutput));
    this.said.result(callId, {
      status,
      detail,
      ...(status === 'error' ? { error: detail ?? 'Tool failed' } : {}),
      ...(status === 'cancelled' ? {} : { output: acpToolOutput(call, this.cwd) }),
    }, this.at);
  }

  private steps(entries: unknown): void {
    this.lastPiece = undefined;
    const shown = describeTaskList(readTaskList(entries) ?? []);
    if (!shown) return;
    const callId = `plan-${this.plan}`;
    this.said.call({ callId, ...shown.call }, this.at);
    this.said.result(callId, { status: 'done', ...shown.result }, this.at);
  }
}

/** What some agents put into the user's message themselves. */
const NOT_TYPED = /<(system-reminder|task-notification|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g;

/** An agent that is only asked: it gets no prompt, no folder of files, and a no to whatever it wants to do. */
class AskedAgent {
  isVersion2 = false;
  private readonly waiting = new Map<number, { readonly resolve: (answer: unknown) => void; readonly reject: (err: Error) => void }>();
  private readonly listeners = new Map<string, (update: Json) => void>();
  private readonly stderr = createStderrRingBuffer();
  private readonly stop = new AbortController();
  private nextId = 1;
  private hasEnded = false;
  private isSilent = false;

  constructor(private readonly program: AcpSubprocessLike) {
    void drainStream(program.stderr, this.stderr, this.stop.signal);
    void this.read();
  }

  get isOver(): boolean {
    return this.hasEnded || this.isSilent;
  }

  async begin(timeoutMs: number): Promise<Record<string, unknown> | null> {
    const params = acpInitializeParams({ version: GOODVIBES_VERSION, readsFiles: false, promptSuggestions: false });
    const answer = asRecord(await this.request('initialize', params, timeoutMs));
    this.isVersion2 = speaksVersion2(answer);
    return answer && this.isVersion2 ? answerFromVersion2(answer) : answer;
  }

  listen(sessionId: string, listener: ((update: Json) => void) | undefined): void {
    if (listener) this.listeners.set(sessionId, listener);
    else this.listeners.delete(sessionId);
  }

  request(method: string, params: Json, timeoutMs: number): Promise<unknown> {
    if (this.hasEnded) return Promise.reject(this.goneError());
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.isSilent = true;
        this.waiting.delete(id);
        reject(new Error(`The agent did not answer within ${Math.round(timeoutMs / 1_000)} seconds.`));
      }, timeoutMs);
      unrefTimer(timer);
      const settled = <T>(settle: (value: T) => void) => (value: T): void => {
        clearTimeout(timer);
        this.waiting.delete(id);
        settle(value);
      };
      this.waiting.set(id, { resolve: settled(resolve), reject: settled(reject) });
      this.send({ id, ...(this.isVersion2 ? requestToVersion2(method, params, (name) => name) : { method, params }) });
    });
  }

  async close(): Promise<void> {
    this.hasEnded = true;
    this.stop.abort();
    this.endWaiting();
    await stopChildGracefully(this.program, { graceMs: PROGRAM_STOP_GRACE_MS, forcedExitMs: ACP_CHILD_FORCED_EXIT_MS });
  }

  private send(message: Json): void {
    try {
      this.program.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
      this.program.stdin.flush?.();
    } catch (err) {
      this.stderr.append(err instanceof Error ? err.message : String(err));
    }
  }

  private goneError(): Error {
    const tail = this.stderr.tail();
    return new Error(`The agent ended${tail ? `: ${tail}` : '.'}`);
  }

  private endWaiting(): void {
    for (const { reject } of [...this.waiting.values()]) reject(this.goneError());
  }

  private async read(): Promise<void> {
    const reader = this.program.stdout.getReader();
    const cancel = (): void => { void reader.cancel().catch(() => {}); };
    this.stop.signal.addEventListener('abort', cancel, { once: true });
    const lines = new NdjsonLineBuffer(MAX_LINE_CHARS);
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        for (const line of done ? lines.flush() : lines.push(decoder.decode(value, { stream: true }))) this.take(line);
        if (done) break;
      }
    } catch (err) {
      this.stderr.append(err instanceof Error ? err.message : String(err));
    } finally {
      this.hasEnded = true;
      this.endWaiting();
    }
  }

  private take(line: string): void {
    let message: Json | null;
    try {
      message = asRecord(JSON.parse(line));
    } catch {
      return;
    }
    const { id, method } = message ?? {};
    const params = asRecord(message?.['params']);
    if (method === 'session/update') {
      this.listeners.get(String(params?.['sessionId']))?.(asRecord(params?.['update']) ?? {});
    } else if (typeof method === 'string') {
      if (id === undefined) return;
      this.send(method === 'session/request_permission'
        ? { id, result: { outcome: { outcome: 'cancelled' } } }
        : { id, error: { code: UNKNOWN_METHOD_CODE, message: `Method not found: ${method}` } });
    } else if (typeof id === 'number') {
      const waiting = this.waiting.get(id);
      const error = asRecord(message?.['error']);
      if (!error) waiting?.resolve(message?.['result']);
      else {
        const details = asRecord(error['data'])?.['details'];
        const said = [error['message'], details].filter((part) => words(part)).join(': ');
        waiting?.reject(new AcpRequestError(sanitizeDriverErrorText(said || 'The agent refused the request.'), typeof error['code'] === 'number' ? error['code'] : undefined));
      }
    }
  }
}
