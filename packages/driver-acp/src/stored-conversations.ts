/**
 * The conversations an ACP agent has stored. It names them, and hands one over by opening it: what was
 * said in it comes once more as reports, without times.
 */
import { basename, isAbsolute } from 'node:path';
import { MAX_ADDITIONAL_FOLDERS, titleFrom, unrefTimer, type AttachmentRecord, type ProgramConversation } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  AskedProgram,
  CannotListConversationsError,
  describeTaskList,
  ProgramRefusalError,
  ProgramSignInNeededError,
  readTaskList,
  storedAttachment,
  StoredMessages,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import type { AcpSubprocessLike } from './index.ts';
import {
  ACP_AUTH_REQUIRED_CODE,
  ACP_HANDSHAKE_TIMEOUT_MS,
  acpInitializeParams,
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
/** Some agents answer first and hand the conversation over after that. It has to begin within this time, */
const REPLAY_START_MS = 3_000;
/** and it is over when nothing has come for this long. */
const REPLAY_QUIET_MS = 400;
const MAX_ID_CHARS = 1_024;
const MAX_FOLDER_CHARS = 4_096;

const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const announces = (group: Json | null, what: string): boolean => group?.[what] === true || asRecord(group?.[what]) !== null;
const isFolderPath = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value) && value.length <= MAX_FOLDER_CHARS;

export interface AskedAcpAgent {
  readonly program: AcpSubprocessLike;
  readonly name: string;
  readonly handshakeTimeoutMs?: number | undefined;
  /** The model a conversation is on, from the answer to its opening. */
  readonly currentModel: (setup: Record<string, unknown> | null) => string | undefined;
}

/** Asks an agent that was just started which conversations it has. It takes the agent over, and ends it. */
export async function openAcpConversations({ program, name, handshakeTimeoutMs, currentModel }: AskedAcpAgent): Promise<StoredConversations> {
  const listeners = new Map<string, (update: Json) => void>();
  const agent = new AskedProgram(program, {
    notice: (method, params) => {
      if (method === 'session/update') listeners.get(String(params['sessionId']))?.(asRecord(params['update']) ?? {});
    },
    request: (method) => (method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : undefined),
  });
  let isVersion2 = false;
  let takesFolders = false;
  /** When each conversation was used last, which is all an agent tells of its times. */
  const lastUsed = new Map<string, number>();

  const request = async (method: string, params: Json, timeoutMs: number): Promise<unknown> => {
    const sent = isVersion2 ? requestToVersion2(method, params, (command) => command) : { method, params };
    try {
      return await agent.request(sent.method, sent.params, timeoutMs);
    } catch (err) {
      if (!(err instanceof ProgramRefusalError)) throw err;
      if (err.code === ACP_AUTH_REQUIRED_CODE) throw new ProgramSignInNeededError(`${name} is not signed in.`);
      if (err.isUnknownMethod && method === 'session/list') throw cannotList();
      throw err;
    }
  };
  const cannotList = (): Error => new CannotListConversationsError(`${name} does not list its conversations for other programs.`);

  const row = (session: Json | null): ProgramConversation | undefined => {
    const id = session?.['sessionId'];
    const cwd = session?.['cwd'];
    if (typeof id !== 'string' || !id.trim() || id.length > MAX_ID_CHARS) return undefined;
    if (!isFolderPath(cwd)) return undefined;
    if (basename(cwd).startsWith(MODEL_LIST_FOLDER)) return undefined;
    const others = session?.['additionalDirectories'];
    const additionalFolders = takesFolders && Array.isArray(others)
      ? [...new Set(others.filter(isFolderPath))].filter((folder) => folder !== cwd).slice(0, MAX_ADDITIONAL_FOLDERS)
      : [];
    const lastUsedAt = Date.parse(String(session?.['updatedAt'] ?? ''));
    if (Number.isFinite(lastUsedAt)) lastUsed.set(id, lastUsedAt);
    return {
      id,
      title: titleFrom(words(session?.['title']) ?? ''),
      cwd,
      ...(additionalFolders.length > 0 ? { additionalFolders } : {}),
      ...(Number.isFinite(lastUsedAt) ? { lastUsedAt } : {}),
    };
  };

  try {
    const opening = acpInitializeParams({ version: GOODVIBES_VERSION, readsFiles: false, promptSuggestions: false });
    const answer = asRecord(await request('initialize', opening, handshakeTimeoutMs ?? ACP_HANDSHAKE_TIMEOUT_MS));
    isVersion2 = speaksVersion2(answer);
    const abilities = asRecord((answer && isVersion2 ? answerFromVersion2(answer) : answer)?.['agentCapabilities']);
    const sessions = asRecord(abilities?.['sessionCapabilities']);
    if (!announces(sessions, 'list')) throw cannotList();
    takesFolders = announces(sessions, 'additionalDirectories');
    const loads = abilities?.['loadSession'] === true;
    if (!loads && !announces(sessions, 'resume')) {
      throw new CannotListConversationsError(`${name} lists its conversations, but cannot open one again.`);
    }
    // In version 2 it is not announced whether an agent hands over what was said when it goes on.
    const isWithoutHistory = !loads && !isVersion2;

    return {
      isWithoutHistory,
      list: async ({ cwd, cursor }): Promise<StoredConversationPage> => {
        const page = asRecord(await request('session/list', { ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }, LIST_TIMEOUT_MS));
        const next = words(page?.['nextCursor']);
        const rows = (Array.isArray(page?.['sessions']) ? page['sessions'] : []).map((entry: unknown) => row(asRecord(entry)));
        return {
          conversations: rows.filter((entry) => entry !== undefined).filter((entry) => !cwd || entry.cwd === cwd),
          ...(next ? { cursor: next } : {}),
        };
      },
      read: async ({ id, cwd, additionalFolders = [] }): Promise<StoredConversation> => {
        const replay = new Replay(cwd, lastUsed.get(id), isVersion2 ? new ReportsFromVersion2() : undefined);
        const until = Date.now() + REPLAY_LIMIT_MS;
        const folders = { cwd, ...(takesFolders && additionalFolders.length > 0 ? { additionalDirectories: additionalFolders } : {}) };
        listeners.set(id, (update) => replay.take(update));
        try {
          const setup = await request(loads ? 'session/load' : 'session/resume', { sessionId: id, ...folders, mcpServers: [] }, ACP_REOPEN_TIMEOUT_MS);
          const answeredAt = Date.now();
          while (!isWithoutHistory) {
            const { heardAt } = replay;
            const isOverAt = heardAt === undefined ? answeredAt + REPLAY_START_MS : Math.max(heardAt, answeredAt) + REPLAY_QUIET_MS;
            const left = Math.min(isOverAt, until) - Date.now();
            if (left <= 0) break;
            await new Promise<void>((done) => { unrefTimer(setTimeout(done, Math.min(left, REPLAY_QUIET_MS))); });
          }
          const read = replay.finish(currentModel(asRecord(isVersion2 ? setupFromVersion2(setup) : setup)));
          return read.messages.length === 0 && !loads ? { ...read, isWithoutHistory: true } : read;
        } finally {
          listeners.delete(id);
        }
      },
      ...(announces(sessions, 'delete')
        ? { delete: async ({ id }: { readonly id: string }) => { await request('session/delete', { sessionId: id }, LIST_TIMEOUT_MS); } }
        : {}),
      isOver: () => agent.isOver,
      close: () => agent.close(),
    };
  } catch (err) {
    await agent.close();
    throw err;
  }
}

/** What some agents put into the user's message themselves. */
const NOT_TYPED = /<(system-reminder|task-notification|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g;

/** Puts what an agent reports of a conversation back together. */
export class Replay {
  heardAt: number | undefined;
  private readonly said = new StoredMessages();
  private readonly calls = new Map<string, AcpToolCallState>();
  private request: { readonly messageId: unknown; readonly blocks: unknown[] } | undefined;
  private lastPiece: string | undefined;
  private title: string | undefined;
  private requests = 0;

  constructor(
    private readonly cwd: string,
    private readonly at: number | undefined,
    private readonly version2: ReportsFromVersion2 | undefined,
  ) {}

  take(update: Json): void {
    this.heardAt = Date.now();
    const kind = String(update['sessionUpdate']);
    if (kind === 'user_message_chunk' || kind === 'user_message') {
      this.takeRequest(update, kind === 'user_message');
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

  /** A message of the user comes in pieces, or `isWhole` in place of the pieces before it. */
  private takeRequest({ messageId, content }: Json, isWhole: boolean): void {
    if (this.request?.messageId !== messageId) this.endRequest();
    this.request ??= { messageId, blocks: [] };
    if (isWhole) this.request.blocks.length = 0;
    this.request.blocks.push(...(Array.isArray(content) ? content : [content]));
  }

  private endRequest(): void {
    const { request } = this;
    this.request = undefined;
    if (!request) return;
    this.lastPiece = undefined;
    this.requests += 1;
    const attached: AttachmentRecord[] = [];
    const text = request.blocks.map((entry, i) => {
      const block = asRecord(entry);
      if (block?.['type'] === 'image' || block?.['type'] === 'audio') {
        const file = storedAttachment(`${this.requests}-${i}`, String(block['type']), String(block['mimeType'] ?? ''), String(block['data'] ?? ''));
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
    }, undefined);
  }

  private steps(entries: unknown): void {
    this.lastPiece = undefined;
    const shown = describeTaskList(readTaskList(entries) ?? []);
    if (!shown) return;
    const callId = `plan-${this.requests}`;
    this.said.call({ callId, ...shown.call }, this.at);
    this.said.result(callId, { status: 'done', ...shown.result }, undefined);
  }
}
