/** The conversations a program keeps itself: how a driver lists them, reads one and deletes one. */
import { readFile, stat } from 'node:fs/promises';
import {
  boundToolOutput,
  describeToolOutput,
  fileSizeText,
  firstChars,
  titleFrom,
  type AttachmentRecord,
  type MessageDeliveryState,
  type MessagePart,
  type ProgramConversation,
  type ToolActivitySummary,
  type ToolOutput,
} from '@goodvibes/contracts';
import { beginsWithNote, withoutNotes } from '@goodvibes/contracts/message-notes';
import { hasRoom } from '@goodvibes/sandbox';
import type { AddedMessages, AddedMessagesQuestion, KnownPosition } from './external-messages.ts';

export interface StoredConversationPage {
  readonly conversations: readonly ProgramConversation[];
  /** Asks for the next page; an empty page with one is not the end. */
  readonly cursor?: string | undefined;
}

export interface StoredMessage {
  readonly role: 'user' | 'assistant';
  /**
   * What the program calls a message of the user, or the turn that begins with it: where it can go back to. With a program
   * that goes back to the end of a reply, the reply has one too.
   */
  readonly nativeId?: string | undefined;
  readonly content: string;
  readonly thinking?: string | undefined;
  readonly parts: readonly MessagePart[];
  readonly tools: readonly ToolActivitySummary[];
  /** What the calls in `tools` gave back. */
  readonly outputs: ReadonlyArray<{ readonly callId: string; readonly text: string }>;
  readonly attachments: readonly AttachmentRecord[];
  readonly model?: string | undefined;
  readonly deliveryState: MessageDeliveryState;
  readonly error?: string | undefined;
  readonly startedAt: number;
  readonly endedAt: number;
}

export interface StoredConversation {
  /** The title the user or the program gave it; empty when there is none. */
  readonly title: string;
  /** The first line of the first request, for a conversation without a title. */
  readonly firstRequest: string;
  /** The folder it works in, when the program says it. */
  readonly cwd?: string | undefined;
  /** The model it used last. */
  readonly model?: string | undefined;
  readonly messages: readonly StoredMessage[];
  /** How many of the oldest messages are left out, because the conversation is too large. */
  readonly leftOut: number;
  /** The program does not tell what was said in it. */
  readonly isWithoutHistory?: boolean | undefined;
  /** Where it ends, for a program that can say later what came after that. */
  readonly end?: KnownPosition | undefined;
}

/** A program's own conversations, for as long as it is open to be asked about them. */
export interface StoredConversations {
  /** The program can go on in its conversations, but does not tell what was said in them. */
  readonly isWithoutHistory?: boolean | undefined;
  /** Newest first. Without `cwd` those of all folders. `limit` is how many are wanted at once. */
  list(options: { readonly cwd?: string | undefined; readonly cursor?: string | undefined; readonly limit: number }): Promise<StoredConversationPage>;
  read(conversation: Pick<ProgramConversation, 'id' | 'cwd' | 'additionalFolders'>): Promise<StoredConversation>;
  /** What the user has added to a conversation of GoodVibes in the program itself. */
  readAdded?(question: AddedMessagesQuestion): Promise<AddedMessages>;
  delete?(conversation: { readonly id: string }): Promise<void>;
  /** The program has ended or does not answer any more: for the next request it has to be opened again. */
  isOver?(): boolean;
  /** Ends the program, if one was started. */
  close(): Promise<void>;
}

/** The program has no way to say which conversations it has. */
export class CannotListConversationsError extends Error {
  override readonly name = 'CannotListConversationsError';
}

/** The program is not on this machine. */
export class ProgramNotInstalledError extends Error {
  override readonly name = 'ProgramNotInstalledError';
}

const MAX_KEPT_CHARS = 64 * 1024 * 1024;
const MAX_LABEL_CHARS = 200;

interface MessageUnderWay {
  readonly role: StoredMessage['role'];
  nativeId: string | undefined;
  content: string;
  thinking: string;
  readonly parts: MessagePart[];
  readonly tools: ToolActivitySummary[];
  readonly outputs: Array<{ readonly callId: string; readonly text: string }>;
  readonly attachments: readonly AttachmentRecord[];
  model: string | undefined;
  deliveryState: MessageDeliveryState;
  error: string | undefined;
  readonly startedAt: number | undefined;
  endedAt: number | undefined;
  /** How much of what is kept it takes. */
  chars: number;
}

/**
 * Puts together what a program has stored, piece by piece and oldest first, in the form GoodVibes
 * keeps its own replies in. All that the program did between two messages of the user is one reply.
 */
export class StoredMessages {
  private readonly messages: MessageUnderWay[] = [];
  private readonly calls = new Map<string, MessageUnderWay>();
  private lastAt: number | undefined;
  private model: string | undefined;
  private firstRequest = '';
  private leftOut = 0;
  private chars = 0;

  constructor(private readonly maxChars = MAX_KEPT_CHARS) {}

  user(sent: string, at: number | undefined, files: readonly SentFile[] = [], nativeId?: string): void {
    const written = withoutNotes(sent);
    const attachments = files.flatMap((file) => ('lost' in file ? [] : [file]));
    const lost = files.flatMap((file) => ('lost' in file ? [`[${file.name}: ${file.lost}]`] : []));
    const content = lost.length === 0 ? written : [written.trim(), ...lost].filter(Boolean).join('\n');
    if (!content.trim() && attachments.length === 0) return;
    const message = this.begin('user', at, attachments, nativeId);
    message.content = content;
    this.firstRequest ||= titleFrom(written);
    this.grow(message, content.length + attachments.reduce((sum, a) => sum + (a.dataBase64?.length ?? 0), 0));
  }

  /** A paragraph of the reply, or with `joins` a piece that goes on right where the last one ended. */
  text(words: string, at: number | undefined, joins = false): void {
    const isNew = !this.isOn('text');
    if (joins && !isNew ? !words : !words.trim()) return;
    const reply = this.reply(at);
    if (reply.content && (isNew || !joins)) reply.content += '\n\n';
    if (isNew) reply.parts.push({ kind: 'text', at: reply.content.length });
    reply.content += words;
    this.grow(reply, words.length);
  }

  thinking(words: string, at: number | undefined, joins = false): void {
    const isNew = !this.isOn('thinking');
    if (joins && !isNew ? !words : !words.trim()) return;
    const reply = this.reply(at);
    if (reply.thinking && (isNew || !joins)) reply.thinking += '\n\n';
    if (isNew) reply.parts.push({ kind: 'thinking', at: reply.thinking.length });
    reply.thinking += words;
    this.grow(reply, words.length);
  }

  private isOn(kind: MessagePart['kind']): boolean {
    const last = this.messages.at(-1);
    return last?.role === 'assistant' && last.parts.at(-1)?.kind === kind;
  }

  /** A call the program made; one it names again is the same call. */
  call(call: { readonly callId: string; readonly toolName: string; readonly label: string }, at: number | undefined): void {
    const callId = call.callId.trim();
    if (!callId) return;
    const label = firstChars(call.label.replace(/\s+/g, ' ').trim(), MAX_LABEL_CHARS) || call.toolName;
    const known = this.calls.get(callId);
    const index = known?.tools.findIndex((tool) => tool.callId === callId) ?? -1;
    if (known && index >= 0) {
      known.tools[index] = { ...known.tools[index]!, label };
      return;
    }
    const reply = this.reply(at);
    // Until a result says otherwise, the call was cut off.
    reply.tools.push({ callId, toolName: call.toolName || 'tool', status: 'cancelled', label, startedAt: this.lastAt ?? Date.now() });
    reply.parts.push({ kind: 'tool', callId });
    this.calls.set(callId, reply);
    this.grow(reply, label.length);
  }

  result(
    callId: string,
    result: {
      readonly status: 'done' | 'error' | 'cancelled';
      readonly detail?: string | undefined;
      readonly error?: string | undefined;
      readonly output?: ToolOutput | undefined;
      /** From a program that says how long the call took, but not when it ended. */
      readonly tookMs?: number | undefined;
    },
    /** When it ended; undefined when the program does not say it. */
    at: number | undefined,
  ): void {
    const reply = this.calls.get(callId.trim());
    const index = reply?.tools.findIndex((tool) => tool.callId === callId.trim()) ?? -1;
    if (!reply || index < 0) return;
    const now = this.passed(at);
    if (now !== undefined) reply.endedAt = now;
    const { callId: id, toolName, label, startedAt } = reply.tools[index]!;
    const finishedAt = result.tookMs !== undefined ? startedAt + Math.max(0, Math.round(result.tookMs))
      : at !== undefined ? now : undefined;
    const output = result.output?.text ? boundToolOutput(result.output) : undefined;
    const detail = firstChars(result.detail?.trim() ?? '', MAX_LABEL_CHARS);
    const error = firstChars(result.error?.trim() ?? '', MAX_LABEL_CHARS);
    reply.tools[index] = {
      callId: id,
      toolName,
      label,
      startedAt,
      ...(finishedAt === undefined ? {} : { finishedAt }),
      status: result.status,
      ...(detail ? { detail } : {}),
      ...(error ? { error } : {}),
      ...(output ? { output: describeToolOutput(output) } : {}),
    };
    if (!output) return;
    const kept = reply.outputs.findIndex((o) => o.callId === id);
    const [replaced] = reply.outputs.splice(kept < 0 ? reply.outputs.length : kept, 1, { callId: id, text: output.text });
    this.grow(reply, output.text.length - (replaced?.text.length ?? 0));
  }

  /** The model the next pieces come from. */
  use(model: string | undefined): void {
    if (!model) return;
    this.model = model;
    const last = this.messages.at(-1);
    if (last?.role === 'assistant') last.model = model;
  }

  /** What the program calls the last piece of the reply so far. */
  endsAt(nativeId: string): void {
    const last = this.messages.at(-1);
    if (last?.role === 'assistant') last.nativeId = nativeId;
  }

  /** The user stopped the reply. */
  stopped(): void {
    const last = this.messages.at(-1);
    if (last?.role === 'assistant') last.deliveryState = 'cancelled';
  }

  /** The program could not answer, or not to the end. What it says after that is a reply again. */
  failed(why: string, at: number | undefined): void {
    const reply = this.reply(at);
    reply.deliveryState = 'failed';
    reply.error = why.trim();
    this.grow(reply, why.length);
  }

  /** Messages before the first one put here that were not even read. */
  leaveOut(count: number): void {
    this.leftOut += count;
  }

  finish(about: Partial<Pick<StoredConversation, 'title' | 'cwd' | 'model' | 'end'>>): StoredConversation {
    let before = this.messages.find((m) => m.startedAt !== undefined)?.startedAt ?? Date.now();
    const messages = this.messages.map((m): StoredMessage => {
      const startedAt = m.startedAt ?? before;
      const endedAt = Math.max(startedAt, m.endedAt ?? startedAt);
      before = startedAt;
      return {
        role: m.role,
        ...(m.nativeId === undefined ? {} : { nativeId: m.nativeId }),
        content: m.content,
        ...(m.thinking ? { thinking: m.thinking } : {}),
        parts: m.parts,
        tools: m.tools,
        outputs: m.outputs,
        attachments: m.attachments,
        ...(m.model ? { model: m.model } : {}),
        deliveryState: m.deliveryState,
        ...(m.error ? { error: m.error } : {}),
        startedAt,
        endedAt,
      };
    });
    const model = about.model ?? this.model;
    return {
      title: about.title ?? '',
      firstRequest: this.firstRequest,
      ...(about.cwd ? { cwd: about.cwd } : {}),
      ...(model ? { model } : {}),
      messages,
      leftOut: this.leftOut,
      ...(about.end ? { end: about.end } : {}),
    };
  }

  /** Times never go back: the order the program gives is the order it was said in. */
  private passed(at: number | undefined): number | undefined {
    if (at !== undefined && Number.isFinite(at) && at > 0) this.lastAt = Math.max(this.lastAt ?? 0, Math.round(at));
    return this.lastAt;
  }

  private reply(at: number | undefined): MessageUnderWay {
    const last = this.messages.at(-1);
    if (last?.role !== 'assistant') return this.begin('assistant', at);
    last.endedAt = this.passed(at);
    last.deliveryState = 'sent';
    last.error = undefined;
    return last;
  }

  private begin(
    role: StoredMessage['role'],
    at: number | undefined,
    attachments: readonly AttachmentRecord[] = [],
    nativeId?: string,
  ): MessageUnderWay {
    const startedAt = this.passed(at);
    const message: MessageUnderWay = {
      role,
      nativeId,
      content: '',
      thinking: '',
      parts: [],
      tools: [],
      outputs: [],
      attachments,
      model: role === 'assistant' ? this.model : undefined,
      deliveryState: 'sent',
      error: undefined,
      startedAt,
      endedAt: startedAt,
      chars: 0,
    };
    this.messages.push(message);
    return message;
  }

  /** Lets go of the oldest messages when it becomes too much. */
  private grow(message: MessageUnderWay, chars: number): void {
    message.chars += chars;
    this.chars += chars;
    while (this.chars > this.maxChars && this.messages.length > 1) {
      const oldest = this.messages.shift()!;
      for (const { callId } of oldest.tools) this.calls.delete(callId);
      this.chars -= oldest.chars;
      this.leftOut += 1;
    }
  }
}

/** The title of a conversation by its first request, which a program can have cut short. Empty when only what GoodVibes put in front of it is left. */
export function titleByRequest(request: string): string {
  const words = withoutNotes(request);
  return beginsWithNote(words) ? '' : titleFrom(words);
}

/** A file the user sent that cannot be shown any more, and why, in a few words. */
export interface LostFile {
  readonly name: string;
  readonly lost: string;
}

export type SentFile = AttachmentRecord | LostFile;

/** A picture or a file the user sent, from the form programs store it in. */
export function storedAttachment(id: string, name: string, mimeType: string, dataBase64: string): SentFile {
  const padding = dataBase64.endsWith('==') ? 2 : dataBase64.endsWith('=') ? 1 : 0;
  const sizeBytes = Math.floor((dataBase64.length * 3) / 4) - padding;
  if (!mimeType || sizeBytes <= 0) return { name, lost: 'not kept by the program' };
  return { id: id.slice(0, 256), name: firstChars(name, 512), mimeType: mimeType.slice(0, 256), sizeBytes, dataBase64 };
}

/** One of which the program keeps only where it is. */
export async function storedFile(id: string, name: string, mimeType: string, path: string): Promise<SentFile> {
  try {
    const { size } = await stat(path);
    // Twice: the file and its text for the conversation.
    if (!hasRoom(size * 2)) return { name, lost: `too large for the free memory (${fileSizeText(size)})` };
    return storedAttachment(id, name, mimeType, (await readFile(path)).toString('base64'));
  } catch (err) {
    return { name, lost: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'no longer on this computer' : 'could not be read' };
  }
}

/** The type and the content of a `data:` address. */
export function readDataUrl(url: string): { readonly mimeType: string; readonly dataBase64: string } | undefined {
  const [, mimeType, dataBase64] = /^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/s.exec(url) ?? [];
  return mimeType && dataBase64 ? { mimeType, dataBase64 } : undefined;
}
