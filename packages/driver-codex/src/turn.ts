/** One reply of Codex, from the message to its end, put together from the notices about it. */
import { randomUUID } from 'node:crypto';
import { firstChars, signInNeededText } from '@goodvibes/contracts';
import {
  isRateLimitOrQuotaError,
  LEFT_RUNNING,
  readTaskList,
  showTaskList,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import { codexErrorText } from './app-server.ts';
import { codexFileChange, type CodexFileChange } from './approval-card.ts';
import { record, words, type Fields } from './fields.ts';
import { codexItemLabel, codexItemResult, isCodexWorkItem } from './tool-display.ts';
import { isCodexLimitError, type CodexAccountLimits } from './usage-limits.ts';

const needsSignIn = (error: Fields | undefined): boolean => error?.['codexErrorInfo'] === 'unauthorized';

/** Between two messages of Codex, also of two turns for a goal. */
const SEPARATOR = '\n\n';

/** With its reply, stopped by the user, or with an error. */
export type CodexTurnEnd = 'done' | 'cancelled' | Error;

export class CodexTurn {
  /** Aborted when the turn ends or is being stopped: its cards close. */
  readonly over = new AbortController();
  /** The files of each change by its item: the request to make it does not name them. */
  readonly changedFiles = new Map<string, CodexFileChange>();
  readonly result: Promise<DriverTurnResult>;
  /** Resolves when Codex has given the turn its id, without which it cannot be stopped. */
  readonly named: Promise<void>;
  /** Set while the turn is being stopped, and what it then ends as. */
  stopping: { readonly as: 'cancelled' | Error; readonly finished: Promise<void> } | undefined;
  /** Set while Codex has ended one turn for its goal and has not begun the next. */
  isBetween = false;
  /** What the user has written into the reply and the model has not come to yet, in the order it was sent. */
  readonly unread: string[] = [];
  /** Codex has said that the reply came to its end, though it was to be stopped. */
  isComplete = false;
  /** Set once it was stopped and what it has started is being ended, which the end of the turn waits for. */
  endingWork: Promise<void> | undefined;
  /** All its turns in Codex: more than one when Codex works on for its goal. */
  readonly ids = new Set<string>();

  /** What Codex has begun and not reported the end of yet, with its type. */
  private readonly open = new Map<string, string>();
  private givenId: string | undefined;
  private readonly naming = Promise.withResolvers<void>();
  private readonly settling = Promise.withResolvers<DriverTurnResult>();
  private content = '';
  /** How much of that is from earlier turns for the goal. */
  private earlierLength = 0;
  private isSeparatorDue = false;
  /** Codex can write several messages in one turn. */
  private lastMessage: unknown;
  /** The newest message of the user that the model has come to. */
  private lastRead: unknown;
  private usage: DriverTurnUsage | undefined;
  /** The last error Codex does not get over by itself; the end of the turn can say less. */
  private lastError: { readonly reason: string | undefined; readonly isLimit: boolean; readonly needsSignIn: boolean } | undefined;

  constructor(
    readonly callbacks: DriverTurnCallbacks,
    private readonly cwd: string,
  ) {
    this.result = this.settling.promise;
    this.named = this.naming.promise;
  }

  get id(): string | undefined {
    return this.givenId;
  }

  get hasFailed(): boolean {
    return this.lastError !== undefined;
  }

  name(id: string | undefined): void {
    this.givenId ??= id;
    if (this.givenId !== undefined) this.ids.add(this.givenId);
    this.naming.resolve();
  }

  /** Codex works on for its goal in a further turn, which the user sees as more of this one. */
  goOn(id: string): void {
    this.isBetween = false;
    this.givenId = id;
    this.ids.add(id);
    this.lastError = undefined;
    this.earlierLength = this.content.length;
    this.isSeparatorDue = this.content !== '';
  }

  /** Shows what of its last turn never came, from how Codex has stored it. */
  catchUp(items: readonly Fields[]): void {
    for (const item of items) {
      if (item['status'] !== 'inProgress' && this.open.has(String(item['id']))) this.onItemEnd(item);
    }
    const stored = items.flatMap(({ type, text }) => (type === 'agentMessage' && typeof text === 'string' && text ? [text] : [])).join(SEPARATOR);
    const said = this.content.slice(this.earlierLength && this.earlierLength + SEPARATOR.length);
    if (stored.startsWith(said)) this.say(stored.slice(said.length));
  }

  private say(text: string): void {
    if (!text) return;
    const delta = this.isSeparatorDue ? `${SEPARATOR}${text}` : text;
    this.isSeparatorDue = false;
    this.content += delta;
    this.tell((callbacks) => { callbacks.onDelta(delta); });
  }

  /** What the user's side does with a report must not end the reply. */
  tell(report: (callbacks: DriverTurnCallbacks) => void): void {
    try {
      report(this.callbacks);
    } catch {
      // Its own affair.
    }
  }

  settle(end: CodexTurnEnd): void {
    this.over.abort();
    this.naming.resolve();
    if (end instanceof Error) this.settling.reject(end);
    else {
      this.settling.resolve({
        content: this.content, cancelled: end === 'cancelled',
        ...(end === 'cancelled' && this.isComplete ? { isComplete: true } : {}), ...(this.usage ? { usage: this.usage } : {}),
      });
    }
  }

  noteUsage(usage: DriverTurnUsage): void {
    this.usage = usage;
    this.tell((callbacks) => { callbacks.onUsage?.(usage); });
  }

  /** The files of a change that has begun, in this thread or a helper's. */
  noteChangedFiles(item: Fields): void {
    const change = item['type'] === 'fileChange' ? codexFileChange(item, this.cwd) : undefined;
    if (change) this.changedFiles.set(String(item['id']), change);
  }

  note(method: string, params: Fields): void {
    switch (method) {
      case 'item/agentMessage/delta': {
        const { delta, itemId } = params;
        if (typeof delta !== 'string' || !delta) return;
        if (itemId !== this.lastMessage) this.isSeparatorDue = this.content !== '';
        this.lastMessage = itemId;
        this.say(delta);
        return;
      }
      case 'item/started':
        this.onItemStart(record(params['item']) ?? params);
        return;
      case 'item/completed':
        this.onItemEnd(record(params['item']) ?? params);
        return;
      case 'item/mcpToolCall/progress': {
        const { itemId, message } = params;
        if (typeof itemId === 'string' && typeof message === 'string' && message) {
          this.tell((callbacks) => { callbacks.onToolProgress?.(itemId, firstChars(message.replace(/\s+/g, ' '), 200)); });
        }
        return;
      }
      case 'turn/plan/updated':
        this.tell((callbacks) => { showTaskList(callbacks, 'tasks', readTaskList(params['plan']) ?? []); });
        return;
      case 'error':
        this.onError(record(params['error']), params['willRetry'] === true);
    }
  }

  /** How the turn has ended, as Codex says it. */
  endOf(params: Fields, limits: CodexAccountLimits): CodexTurnEnd {
    const ended = record(params['turn']) ?? params;
    const status = ended['status'] ?? params['status'];
    if (status === 'interrupted' || status === 'cancelled') return 'cancelled';
    if (status !== 'failed') {
      this.leaveCommands();
      return 'done';
    }
    const error = ended['error'] ?? params['error'];
    if (this.lastError?.needsSignIn || needsSignIn(record(error))) return new Error(signInNeededText('Codex'));
    const reason = this.lastError?.reason ?? words(error) ?? words(record(error)?.['message']) ?? 'Codex could not answer and did not say why.';
    const isLimit = this.lastError?.isLimit || isCodexLimitError(record(error)) || isRateLimitOrQuotaError(reason);
    return isLimit ? limits.reachedError(codexErrorText(reason)) : new Error(codexErrorText(reason));
  }

  private leaveCommands(): void {
    for (const [callId, type] of this.open) {
      if (type !== 'commandExecution') continue;
      this.tell((callbacks) => { void callbacks.onToolResult(callId, LEFT_RUNNING.status, LEFT_RUNNING.detail); });
    }
    this.open.clear();
  }

  /** Codex names each message as the model comes to it, first the one that asked for the reply. */
  private noteRead(item: Fields): void {
    const { id } = item;
    if (item['type'] !== 'userMessage' || id === this.lastRead) return;
    const isFirst = this.lastRead === undefined && this.content === '';
    this.lastRead = id;
    const read = isFirst ? [] : this.unread.splice(0, 1);
    if (read.length > 0) this.tell((callbacks) => { callbacks.onTakenIn?.(read); });
  }

  private onItemStart(item: Fields): void {
    this.noteRead(item);
    const type = String(item['type'] ?? 'tool');
    this.open.set(String(item['id']), type);
    if (type === 'contextCompaction') this.tell((callbacks) => { callbacks.onCompaction?.('running'); });
    this.noteChangedFiles(item);
    if (!isCodexWorkItem(type)) return;
    this.tellMcpCall(item);
    this.tell((callbacks) => {
      callbacks.onToolCall({
        callId: String(item['id'] ?? randomUUID()),
        toolName: type,
        label: codexItemLabel(item, this.cwd),
        status: 'running',
        startedAt: Date.now(),
      });
    });
  }

  private tellMcpCall(item: Fields): void {
    const { id, type, server, tool, arguments: input, result } = item;
    if (type !== 'mcpToolCall' || typeof id !== 'string' || typeof server !== 'string' || typeof tool !== 'string') return;
    this.tell((callbacks) => {
      callbacks.onMcpCall?.(id, { toolName: `mcp:${server}:${tool}`, arguments: input, ...(record(result) ? { result } : {}) });
    });
  }

  private onItemEnd(item: Fields): void {
    this.noteRead(item);
    const type = String(item['type'] ?? 'tool');
    if (type === 'contextCompaction') this.tell((callbacks) => { callbacks.onCompaction?.('done'); });
    const callId = String(item['id'] ?? '');
    this.open.delete(callId);
    if (!callId || !isCodexWorkItem(type)) return;
    const { status, detail, error, output } = codexItemResult(item, this.cwd);
    this.tellMcpCall(item);
    this.tell((callbacks) => { void callbacks.onToolResult(callId, status, detail, error, output); });
  }

  private onError(error: Fields | undefined, willRetry: boolean): void {
    const message = words(error?.['message']);
    const reason = words(error?.['additionalDetails']) ?? message;
    if (!willRetry) {
      this.lastError = { reason, isLimit: isCodexLimitError(error), needsSignIn: needsSignIn(error) };
      return;
    }
    // Codex counts at the end of its text: "Reconnecting... 2/5".
    const [attempt, maxAttempts] = (message?.split(' ').at(-1)?.split('/') ?? []).map(Number);
    this.tell((callbacks) => {
      callbacks.onRetry?.({
        ...(attempt && maxAttempts ? { attempt, maxAttempts } : {}),
        reason: reason ?? 'no reason given',
      });
    });
  }
}
