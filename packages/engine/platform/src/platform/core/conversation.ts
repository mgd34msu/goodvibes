import { providerConversation, withHostMessage } from './conversation-provider-projection.js';
import { HostInstructionChannel, type HostInstructions } from './host-instructions.js';
import { declaredNoticePresentation, storedRuntimeEvent } from '../runtime/runtime-event-notices.js';
import type { SystemMessagePresentation } from '../runtime/system-message-presentation.js';
import type { SystemMessageKind, SystemMessagePriorityLevel } from '../runtime/system-message-policy.js';
import type { RuntimeEventProvenance } from '../../events/occurrence.js';
import { turnFailureText, type TurnFailureReading } from './turn-failure.js';
import type { ProviderMessage, ContentPart } from '../providers/interface.js';
import { cloneReasoningBlocks, sameReasoningBlocks, type ReasoningBlock } from '../providers/reasoning-blocks.js';
import { SessionTree, type SessionTreeLabelInfo, type SessionTreeState, type SessionTreeViewNode } from '../sessions/session-tree.js';
import { summarizeAbandonedBranch } from './branch-summary.js';
import type { ToolCall, ToolHostEvidence, ToolResult } from '../types/tools.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { CompactionContext } from './context-compaction.js';
import type { CompactionReceipt } from './compaction-types.js';
import type { SessionMemoryStore } from './session-memory.js';
import type { SessionLineageTracker } from './session-lineage.js';
import { buildTranscriptEventIndex, TranscriptSourceChangedError, type TranscriptReadingOptions } from './transcript-events/index.js';
import { compactConversation } from './conversation-compaction.js';
import {
  cloneBranchMap,
  cloneMessages,
  deriveConversationTitle,
  restoreKeptMessages,
  restoreBranchMap,
} from './conversation-utils.js';
import { logger } from '../utils/logger.js';
import { revisionSource, type RevisionSource } from '../utils/revision.js';
import { archiveVerificationCompaction, detachVerificationMessages, forkVerificationArchive, isVerificationRuntimeMessage, mergeVerificationArchive, resetVerificationArchives,
  restoreVerificationBranch, restoreVerificationMessages, retainVerificationMessagePositions, switchVerificationArchive, updateVerificationMessage } from './verification/archive.js';

export type TranscriptEventIndex = Awaited<ReturnType<typeof buildTranscriptEventIndex>>;

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
};

type AssistantMessage = {
  role: 'assistant';
  content: string;
  toolCalls?: ToolCall[] | undefined;
  reasoningContent?: string | undefined;
  reasoningSummary?: string | undefined;
  /** Structured provider reasoning blocks & opaque signatures for same-provider replay. */
  reasoningBlocks?: readonly ReasoningBlock[] | undefined;
  usage?: TokenUsage | undefined;
  model?: string | undefined;
  provider?: string | undefined;
  /** A completed acknowledgement request; billed independently, without the main turn's tool definitions. */
  followUp?: true | undefined;
  /** The correlation id of the submitted request whose turn wrote this reply; absent when the turn carried none. */
  correlationId?: string | undefined;
};

export type NoticeLevel = 'info' | 'success' | 'warning' | 'error';
export type NoticeKind = SystemMessageKind;
/** What the writer of a notice knows about it, stored on the message so no reader has to work it out again. */
export interface NoticeMeta {
  readonly level: NoticeLevel;
  readonly kind?: NoticeKind | undefined;
  readonly priority?: SystemMessagePriorityLevel | undefined;
  /**
   * The condition the notice is about, when it can end (a decision model that
   * stopped answering): `withdrawNotice(key)` takes the notice back once it
   * has, and a second notice with the same key updates the first.
   */
  readonly key?: string | undefined;
}

/** The runtime event a turn's failure line restates (`addTurnFailure`). */
export const TURN_FAILURE_EVENT = 'TURN_ERROR';
/** The runtime event the line saying a turn's model request failed and is being retried restates (`addTurnRetry`). */
export const TURN_RETRY_EVENT = 'STREAM_RETRY';
/** The output of a command the person ran with `!` (`addShellOutput`). */
export const SHELL_OUTPUT_EVENT = 'SHELL_PASSTHROUGH';
/** Why the person's message was not sent, or what it needs from them (`addInputNotice`). */
export const INPUT_NOTICE_EVENT = 'INPUT_NOTICE';
/** Files this session changed were changed back under it by someone else (`addWorkspaceNotice`). */
export const WORKSPACE_NOTICE_EVENT = 'WORKSPACE_CHANGED_UNDER';

/**
 * True for a line the transcript draws in place even where other notices are
 * shown only as toasts and notifications: why a turn failed, why it is waiting
 * on a retry, the output of a `!` command the person ran, why a message the
 * person sent was not taken, and that another session took back this one's change.
 */
export function isTranscriptNotice(message: { readonly role: string; readonly runtimeEvent?: RuntimeEventProvenance | undefined }): boolean {
  const type = message.role === 'system' ? message.runtimeEvent?.type : undefined;
  return type === TURN_FAILURE_EVENT || type === TURN_RETRY_EVENT || type === SHELL_OUTPUT_EVENT || type === INPUT_NOTICE_EVENT
    || type === WORKSPACE_NOTICE_EVENT;
}

/** The level a line takes when its writer declared nothing: shown as information, never read by a model. */
export const INFO_NOTICE: NoticeMeta = Object.freeze({ level: 'info' });

/** The transcript colour of a declared notice. */
export function noticePresentation(notice: NoticeMeta): SystemMessagePresentation {
  return Object.freeze({ severity: notice.level === 'error' ? 'error' : notice.level === 'warning' ? 'warning' : 'info' });
}

const SEVERITIES: ReadonlySet<string> = new Set(['error', 'warning', 'info']);

/** A presentation saved in a session file, kept when it names a severity this build shows. */
function storedPresentation(value: unknown): SystemMessagePresentation | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const severity = (value as { severity?: unknown }).severity;
  return typeof severity === 'string' && SEVERITIES.has(severity) ? Object.freeze({ ...(value as SystemMessagePresentation) }) : undefined;
}

export type ConversationMessageSnapshot =
  | { role: 'user'; content: string | ContentPart[]; cancelled?: boolean;
    /** True when this user-role context entry carries a summary of an abandoned branch after `/tree` navigation. */
    branchSummary?: true | undefined;
    /** The correlation id the request was submitted with; absent when the turn carried none. */
    correlationId?: string | undefined }
  | AssistantMessage
  | { role: 'system'; content: string; runtimeEvent?: RuntimeEventProvenance | undefined; presentation?: SystemMessagePresentation | undefined;
    /** Present when the writer declared the notice (addNotice); absent on older lines. */
    notice?: NoticeMeta | undefined;
    /** On a turn's failure line (addTurnFailure): the reading its row is drawn from (core/turn-failure.ts). */
    turnFailure?: TurnFailureReading | undefined }
  | {
    role: 'tool';
    callId: string;
    content: string;
    toolName?: string;
    /** Typed execution state. Absent on legacy/imported results whose outcome is unknown. */
    outcome?: 'ok' | 'error' | 'cancelled';
    /** Host-only facts the tool reported beside its text (a read's observations); saved with the message, never shown to the model. */
    hostEvidence?: ToolHostEvidence | undefined;
    /** The line a person reads for this result in place of `content` (a malformed call the model was asked to send again); never shown to the model. */
    ownerLine?: string | undefined;
  };

type Message = ConversationMessageSnapshot;
export type ConversationTitleSource = 'system' | 'user';

export interface BlockMeta {
  type: 'tool' | 'code' | 'diff' | 'thinking';
  rawContent: string;
  filePath?: string | undefined;
  diffOriginal?: string | undefined;
  diffUpdated?: string | undefined;
  /** Why the diff cannot be applied as one replacement (several hunks or files). */
  unsupported?: string | undefined;
}

function sameTokenUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cacheReadTokens === b.cacheReadTokens &&
    a.cacheWriteTokens === b.cacheWriteTokens
  );
}

function sameToolCalls(a: ToolCall[] | undefined, b: ToolCall[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  return a.every((call, index) => {
    const other = b[index];
    return other !== undefined && call.id === other.id && call.name === other.name
      && JSON.stringify(call.arguments) === JSON.stringify(other.arguments);
  });
}

/**
 * True when `candidate` is the SAME assistant message the store already holds
 * at its tail, a re-delivery, not a new turn.
 *
 * The defect this closes: a hosted conversation opens a fresh event stream per
 * turn and never sends `Last-Event-ID`, so the gateway's catch-up replay
 * re-sends the tail of the previous turn's events, including its
 * `TURN_COMPLETED`, into the next turn's renderer. That renderer has never
 * seen the event, so it appends the previous turn's final assistant message a
 * second time, byte-identical and carrying the identical usage numbers. The
 * observed recovery journal held exactly that: one turn's final message twice,
 * same content, same usage.
 *
 * Why matching on content is safe here rather than merely plausible: this only
 * compares against the IMMEDIATELY PRECEDING message. Two identical assistant
 * messages with nothing between them do not occur in an honest turn, a real
 * repeat is separated by the user message that prompted it, or by the tool
 * messages that answer the tool calls, and either one moves the tail. Requiring
 * the usage counters to match as well means a genuine second call (which bills
 * its own tokens) is not mistaken for a replay.
 *
 * This is the store boundary on purpose. Every durable writer, the recovery
 * snapshot and the session store, serializes this
 * message array, so one guard here covers all of them, and none of them needs
 * its own idea of what a duplicate is.
 *
 * Note this suppresses the SYMPTOM at the boundary where correctness is
 * cheapest to guarantee. The upstream cause (the client not resuming its stream
 * position) is worth fixing on its own, because the same replayed frame also
 * marks the new turn's renderer finished.
 */
function isRedeliveredAssistantMessage(
  previous: Message | undefined,
  candidate: AssistantMessage,
): boolean {
  // Follow-ups are appended once per completed provider request, not replayed
  // TURN_COMPLETED events. Distinct billed requests may have identical replies.
  if (candidate.followUp) return false;
  if (previous === undefined || previous.role !== 'assistant') return false;
  return (
    previous.content === candidate.content &&
    previous.model === candidate.model &&
    previous.provider === candidate.provider &&
    previous.followUp === candidate.followUp &&
    previous.reasoningContent === candidate.reasoningContent &&
    previous.reasoningSummary === candidate.reasoningSummary &&
    sameReasoningBlocks(previous.reasoningBlocks, candidate.reasoningBlocks) &&
    sameTokenUsage(previous.usage, candidate.usage) &&
    sameToolCalls(previous.toolCalls, candidate.toolCalls)
  );
}

export class ConversationManager {
  private messages: Message[] = [];
  private _title = '';
  private _titleSource: ConversationTitleSource = 'system';
  /** A message a control wrote for the person (research's question): it never names the conversation. */
  #notTitledBy: string | undefined;
  private sessionMemoryStore: Pick<SessionMemoryStore, 'list'> | null = null;
  private sessionLineageTracker: Pick<SessionLineageTracker, 'addCompactionEntry'> = {
    addCompactionEntry: () => {},
  };
  private branches = new Map<string, Message[]>();
  private branchLeaves = new Map<string, string | null>();
  private currentBranch = 'main';
  private sessionTree = new SessionTree();
  private streamingMessageIndex = -1;
  private undoStack: Message[][] = [];
  private undoLeaves: Array<string | null> = [];
  private _messagesRevision = 0;
  /** Revisions that only added a notice; see `workRevision`. */
  private _noticeRevisions = 0;
  readonly #revisionSource = revisionSource('conversation', () => this._messagesRevision);
  private _cachedLLMMessages: ProviderMessage[] | null = null;
  private _cachedLLMRevision = -1;
  private transcriptIndex: { readonly revision: number; readonly index: TranscriptEventIndex } | undefined;
  /**
   * What the host tells the model for the next request(s), sent after the
   * history as one trailing message (host-instructions.ts). Not history: not
   * saved, not shown, and it does not move the message revision.
   */
  readonly hostInstructions: HostInstructions = new HostInstructionChannel(() => this.#requestAccepted());
  /** Run as each provider request is assembled, before the host channel is read (see `onRequest`). */
  readonly #requestHooks = new Set<() => void>();
  /** Run after the provider accepted a request (see `onRequestAccepted`). */
  readonly #acceptedHooks = new Set<() => void>();
  /** Run after the conversation is cleared or replaced from saved state (`resetAll`, `fromJSON`). */
  readonly #resetHooks = new Set<() => void>();
  /** The correlation id of the turn now writing, stamped on the user and assistant messages it appends. */
  #turnCorrelationId: string | undefined;

  constructor() {}

  /**
   * Name the submitted request whose turn now writes to this conversation, or
   * `undefined` when it ends. Each user and assistant message appended until
   * then carries it, so a reader can tell which reply answers which request.
   */
  setTurnCorrelation(correlationId: string | undefined): void {
    this.#turnCorrelationId = correlationId;
  }

  /**
   * Run `hook` as each provider request is assembled, before the host channel
   * is read, so something the host learned since the last request (the owner's
   * answer to a question this session asked) rides this one. A hook must be
   * cheap and must not throw; a throw is logged and the request goes on.
   * Returns the function that removes it.
   */
  onRequest(hook: () => void): () => void {
    this.#requestHooks.add(hook);
    return () => { this.#requestHooks.delete(hook); };
  }

  /**
   * Run `hook` after the provider accepted a request (the host channel was
   * told it was delivered): the counterpart of `onRequest`, so what a request
   * hook handed in (the owner's answer) is recorded delivered only once a
   * request carrying it was accepted. Cheap and must not throw; a throw is
   * logged. Returns the function that removes it.
   */
  onRequestAccepted(hook: () => void): () => void {
    this.#acceptedHooks.add(hook);
    return () => { this.#acceptedHooks.delete(hook); };
  }

  /**
   * Run `hook` when the conversation is cleared (`resetAll`) or loaded from
   * saved state (`fromJSON`). Used by session-scoped attachments (such as the
   * prompt-cache warmer) to reset per-session timers and failure state.
   */
  onReset(hook: () => void): () => void {
    this.#resetHooks.add(hook);
    return () => { this.#resetHooks.delete(hook); };
  }

  #notifyReset(): void {
    for (const hook of this.#resetHooks) {
      try {
        hook();
      } catch (error) {
        logger.warn('ConversationManager: a reset hook failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  #requestAccepted(): void {
    for (const hook of this.#acceptedHooks) {
      try {
        hook();
      } catch (error) {
        logger.warn('ConversationManager: a request-accepted hook failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /** Every change to the message history (append, stream update, undo, branch switch, compaction, reset) as a revision source. */
  get revisionSource(): RevisionSource { return this.#revisionSource; }

  /**
   * The revision of what was said and done: every change except a notice
   * appended for the person. A notice is not an observation of work, so a
   * check of the work (completion evidence, a compaction that failed) does
   * not have to start again when one arrives.
   */
  get workRevision(): number { return this._messagesRevision - this._noticeRevisions; }

  private findToolName(callId: string): string | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const message = this.messages[i]!;
      if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
      const match = message.toolCalls.find((call) => call.id === callId);
      if (match?.name) return match.name;
    }
    return undefined;
  }

  public setSessionMemoryStore(store: Pick<SessionMemoryStore, 'list'>): void {
    this.sessionMemoryStore = store;
  }

  public getSessionMemoryStore(): Pick<SessionMemoryStore, 'list'> | null {
    return this.sessionMemoryStore;
  }

  public setSessionLineageTracker(tracker: Pick<SessionLineageTracker, 'addCompactionEntry'>): void {
    this.sessionLineageTracker = tracker;
  }

  public getSessionLineageTracker(): Pick<SessionLineageTracker, 'addCompactionEntry'> {
    return this.sessionLineageTracker;
  }

  /**
   * Returns the conversation messages formatted for the LLM provider.
   *
   * @returns readonly reference, do not mutate; the array is shared across
   *   cache-hit callers until the next conversation mutation.
   */
  public getMessagesForLLM(): ProviderMessage[] {
    if (this._cachedLLMMessages !== null && this._cachedLLMRevision === this._messagesRevision) {
      return this._cachedLLMMessages;
    }
    const result = providerConversation(this.messages);
    this._cachedLLMMessages = result;
    this._cachedLLMRevision = this._messagesRevision;
    return result;
  }

  /**
   * The messages of one provider request: the history (or an explicit
   * pre-request override such as `Pre:llm:chat` mutated messages), then the
   * host channel's text when any is set. Call once per request and call
   * `hostInstructions.delivered()` after the provider accepted it.
   */
  public getMessagesForRequest(baseMessages?: ProviderMessage[]): ProviderMessage[] {
    for (const hook of this.#requestHooks) {
      try {
        hook();
      } catch (error) {
        logger.warn('ConversationManager: a request hook failed; the request goes on without it', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    return withHostMessage(baseMessages ?? this.getMessagesForLLM(), this.hostInstructions.render());
  }

  /**
   * The next user message that holds `text` is a message a control wrote (research's question sent from the Work
   * place): it does not name the conversation, whose title stays its own.
   */
  public leaveTitleFor(text: string): void {
    this.#notTitledBy = text;
  }

  public addUserMessage(content: string | ContentPart[]): void {
    const written = typeof content === 'string' && this.#notTitledBy !== undefined && content.includes(this.#notTitledBy);
    if (written) this.#notTitledBy = undefined;
    if (!written && this._title === '' && typeof content === 'string' && deriveConversationTitle(content).length > 0) {
      this.setSystemTitle(deriveConversationTitle(content));
    }
    const correlationId = this.#turnCorrelationId;
    const msg: Message = { role: 'user', content, ...(correlationId === undefined ? {} : { correlationId }) };
    this.messages.push(msg);
    this.sessionTree.appendMessage(msg);
    // Clear undo stack when new user input is added (can't redo past new input)
    this.undoStack = [];
    this.undoLeaves = [];
    this._messagesRevision++;
    const position = this.messages.length - 1;
    retainVerificationMessagePositions(this, original => original < position ? original : undefined);
  }

  public addAssistantMessage(
    content: string,
    opts?: {
      toolCalls?: ToolCall[] | undefined;
      reasoningContent?: string | undefined;
      reasoningSummary?: string | undefined;
      reasoningBlocks?: readonly ReasoningBlock[] | undefined;
      usage?: TokenUsage | undefined;
      model?: string | undefined;
      provider?: string | undefined;
      followUp?: true | undefined;
    },
  ): void {
    // An answer held on screen while it was checked is replaced by the message itself.
    this.releaseHeldReply();
    const reasoningBlocks = cloneReasoningBlocks(opts?.reasoningBlocks);
    const candidate: AssistantMessage = {
      role: 'assistant',
      content,
      // The history keeps its own copy, so the caller's array cannot change it without moving the revision.
      toolCalls: opts?.toolCalls ? structuredClone(opts.toolCalls) : undefined,
      reasoningContent: opts?.reasoningContent,
      reasoningSummary: opts?.reasoningSummary,
      ...(reasoningBlocks ? { reasoningBlocks } : {}),
      usage: opts?.usage,
      model: opts?.model,
      provider: opts?.provider,
      ...(opts?.followUp ? { followUp: true as const } : {}),
      ...(this.#turnCorrelationId === undefined ? {} : { correlationId: this.#turnCorrelationId }),
    };
    if (isRedeliveredAssistantMessage(this.messages[this.messages.length - 1], candidate)) {
      // Dropped on purpose, see isRedeliveredAssistantMessage. Recorded rather
      // than swallowed: a message that does not land must be explainable later.
      logger.debug('[conversation] dropped a re-delivered assistant message', {
        contentLength: content.length,
        ...(opts?.usage ? { outputTokens: opts.usage.outputTokens } : {}),
      });
      return;
    }
    this.messages.push(candidate);
    this.sessionTree.appendMessage(candidate);
    this._messagesRevision++;
  }

  /**
   * Locate the ancestor leaf ID in `sessionTree` after removing `removedNonSystemCount`
   * trailing non-system messages from the active branch. Preserves all removed
   * nodes in the append-only DAG so `/tree` can still inspect them.
   */
  private findLeafBeforeRemovedMessages(removedNonSystemCount: number): string | null {
    if (removedNonSystemCount <= 0) return this.sessionTree.getActiveLeafId();
    const branch = this.sessionTree.getBranch();
    let remaining = removedNonSystemCount;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i]!;
      if (entry.type === 'message' && entry.message.role !== 'system') {
        remaining--;
        if (remaining === 0) {
          // If removing a legacy duplicate branch-summary message that immediately follows
          // a `branch_summary` entry, step before the `branch_summary` too so getMessages()
          // does not resurrect a synthetic projection of it.
          const prev = branch[i - 1];
          if (entry.message.role === 'user' && entry.message.branchSummary === true && prev?.type === 'branch_summary') {
            return prev.parentId;
          }
          return entry.parentId;
        }
      } else if (entry.type === 'branch_summary') {
        // Match SessionTree.getMessages()'s legacy-duplicate check: a branch_summary projects
        // one synthetic user message unless followed immediately by a legacy duplicate message.
        const next = branch[i + 1];
        if (next?.type === 'message' && next.message.role === 'user' && next.message.branchSummary === true) {
          continue;
        }
        remaining--;
        if (remaining === 0) return entry.parentId;
      } else if (entry.type === 'compaction') {
        remaining--;
        if (remaining === 0) return null;
      }
    }
    return null;
  }

  /**
   * undo - Remove the last complete turn (the last user message and all subsequent
   * non-user messages). Pushes the removed messages onto the undo stack.
   * Returns true if a turn was removed, false if there was nothing to undo.
   */
  public undo(): boolean {
    let lastUserIdx = -1;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      // Host-made user-role messages (tool-result images) belong to the turn, not start it.
      if (msg?.role === 'user' && !isVerificationRuntimeMessage(this, i)) {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return false;
    const turn = this.messages.slice(lastUserIdx);
    const leafBeforeUndo = this.sessionTree.getActiveLeafId();
    const treeNonSystemBefore = this.sessionTree.getMessages().filter((m) => m.role !== 'system').length;
    // Archive first: if the journal write fails, conversation and archive are both unchanged.
    detachVerificationMessages(this, lastUserIdx, turn);
    this.messages.splice(lastUserIdx);
    this.undoStack.push(turn);
    this.undoLeaves.push(leafBeforeUndo);
    const remainingNonSystem = this.messages.filter((m) => m.role !== 'system').length;
    const toRewind = Math.max(0, treeNonSystemBefore - remainingNonSystem);
    if (toRewind > 0) {
      this.sessionTree.navigateTo(this.findLeafBeforeRemovedMessages(toRewind));
    }
    this._messagesRevision++;
    return true;
  }

  /**
   * redo - Restore the most recently undone turn.
   * Returns true if a turn was restored, false if the undo stack is empty.
   */
  public redo(): boolean {
    if (this.undoStack.length === 0) return false;
    const turn = this.undoStack[this.undoStack.length - 1]!;
    const start = this.messages.length;
    restoreVerificationMessages(this, start, turn);
    this.undoStack.pop();
    const redoLeaf = this.undoLeaves.pop();
    this.messages.push(...turn);
    if (redoLeaf !== undefined && this.sessionTree.navigateTo(redoLeaf)) {
      // Restored exact DAG leaf without duplicating nodes.
    } else {
      for (const msg of turn) {
        if (msg.role !== 'system') this.sessionTree.appendMessage(msg);
      }
    }
    this._messagesRevision++;
    return true;
  }

  public addToolResults(results: ToolResult[]): void {
    for (const result of results) {
      // `output` must never be silently dropped on failure, many tools (e.g. exec)
      // put the full diagnostic payload (exit code, stdout, stderr) in `output` even
      // when `success` is false, and leave `error` unset for that failure shape.
      const content = result.output !== undefined
        ? (result.success ? result.output : `Error: ${result.error ? result.error + '\n' : ''}${result.output}`)
        : result.success
          ? 'Tool completed successfully.'
          : `Error: ${result.error ?? 'Unknown error'}`;
      const toolName = this.findToolName(result.callId);
      const toolMsg: Message = {
        role: 'tool',
        callId: result.callId,
        content,
        // A call held only to load its parameters failed nothing: its row is not a failed tool (its ownerLine says so).
        outcome: result.cancelled === true ? 'cancelled' : result.success || result.heldToLoad === true ? 'ok' : 'error',
        ...(toolName ? { toolName } : {}),
        ...(result.hostEvidence ? { hostEvidence: structuredClone(result.hostEvidence) } : {}),
        ...(result.ownerLine ? { ownerLine: result.ownerLine } : {}),
      };
      this.messages.push(toolMsg);
      this.sessionTree.appendMessage(toolMsg);
    }
    this._messagesRevision++;
  }

  /**
   * A line for the person restating a runtime event the producer declared
   * (agent finished, turn cancelled, contract state). Its level comes from the
   * declared event. Display only, like every notice: no model reads it. Any
   * other line is written with `addNotice` and the level its writer knows.
   */
  public addEventNotice(content: string, runtimeEvent: RuntimeEventProvenance): void {
    const presentation = declaredNoticePresentation(content, runtimeEvent) ?? noticePresentation(INFO_NOTICE);
    this.messages.push({ role: 'system', content, presentation,
      ...(runtimeEvent ? { runtimeEvent: storedRuntimeEvent(runtimeEvent) } : {}),
    });
    this._messagesRevision++;
    this._noticeRevisions++;
  }

  /**
   * A line for the person, with what the writer knows about it: its level,
   * and optionally its kind and priority. Display only: it is saved with the
   * history and never sent to the model (that is `hostInstructions`). The level
   * is stored on the message, so showing, restoring or branching it asks no
   * model what it means.
   */
  public addNotice(content: string, meta: NoticeMeta): void {
    const notice: NoticeMeta = Object.freeze({ level: meta.level,
      ...(meta.kind ? { kind: meta.kind } : {}), ...(meta.priority ? { priority: meta.priority } : {}),
      ...(meta.key ? { key: meta.key } : {}) });
    this.messages.push({ role: 'system', content, notice, presentation: noticePresentation(notice) });
    this._messagesRevision++;
    this._noticeRevisions++;
  }

  /**
   * The condition a keyed notice was about has ended: a host that keeps a pile
   * of notices takes it back from there. The line stays in the saved history,
   * where it says what happened when.
   */
  public withdrawNotice(_key: string): void {}

  /** Whether the user-role message at `index` was appended by the host for the model (runtime data), not typed by the person. */
  public isRuntimeMessage(index: number): boolean {
    return isVerificationRuntimeMessage(this, index);
  }

  /**
   * Why a turn ended without an answer, with what to do. Stored like any
   * error notice, and declared as the turn's TURN_ERROR so the transcript
   * draws it under the turn it ended instead of only a toast or a
   * notification. A reading (core/turn-failure.ts) is kept on the line, so
   * its row is drawn from it after a restore too; its text is the line's
   * content. The turn's retry line, when it is the last line, becomes the
   * failure in place: the failure says how many requests failed. Display
   * only; never sent to the model.
   */
  public addTurnFailure(failure: string | TurnFailureReading): void {
    if (typeof failure === 'string') {
      this.addTurnStateNotice(failure, 'error', TURN_FAILURE_EVENT);
      return;
    }
    const notice: NoticeMeta = Object.freeze({ level: 'error' });
    const line: Message = { role: 'system', content: turnFailureText(failure), notice, presentation: noticePresentation(notice),
      runtimeEvent: { type: TURN_FAILURE_EVENT }, turnFailure: structuredClone(failure) };
    const last = this.messages.length - 1;
    const tail = this.messages[last];
    if (tail?.role === 'system' && tail.runtimeEvent?.type === TURN_RETRY_EVENT) {
      this.messages[last] = line;
      this._messagesRevision++;
      this._noticeRevisions++;
      return;
    }
    this.messages.push(line);
    this._messagesRevision++;
    this._noticeRevisions++;
  }

  /** Why a turn's model request failed while it is retried, with what the person can do; drawn under the turn like a failure. */
  public addTurnRetry(content: string): void {
    this.addTurnStateNotice(content, 'warning', TURN_RETRY_EVENT);
  }

  /** The output of a command the person ran with `!`: shown in the transcript where it ran. Display only; the model reads it with the next message. */
  public addShellOutput(content: string, failed: boolean): void {
    this.addTurnStateNotice(content, failed ? 'warning' : 'info', SHELL_OUTPUT_EVENT);
  }

  /** Why the person's message was not sent (or what it needs from them), with what to do: shown in the transcript at once. */
  public addInputNotice(content: string, level: NoticeLevel = 'warning'): void {
    this.addTurnStateNotice(content, level, INPUT_NOTICE_EVENT);
  }

  /**
   * Another session changed back files this session changed (it restored a checkpoint from before them): shown in
   * the transcript where it is learned. Display only; the model is told through `hostInstructions` ('workspace').
   */
  public addWorkspaceNotice(content: string): void {
    this.addTurnStateNotice(content, 'warning', WORKSPACE_NOTICE_EVENT);
  }

  private addTurnStateNotice(content: string, level: NoticeLevel, type: string): void {
    const notice: NoticeMeta = Object.freeze({ level });
    this.messages.push({ role: 'system', content, notice, presentation: noticePresentation(notice), runtimeEvent: { type } });
    this._messagesRevision++;
    this._noticeRevisions++;
  }

  public getLastUserMessage(): string | null {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg?.role === 'user' && !isVerificationRuntimeMessage(this, i)) {
        if (typeof msg.content === 'string') return msg.content;
        // A message with attachments: its text is the text parts, in order.
        const text = msg.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
        return text || null;
      }
    }
    return null;
  }

  /**
   * What the person said in this conversation, oldest first, as text: their own
   * messages only. A host-made message in a user slot (runtime reference data,
   * a tool's pictures) is not theirs and is left out.
   */
  public getOwnerMessages(): string[] {
    const owned: string[] = [];
    for (let i = 0; i < this.messages.length; i++) {
      const msg = this.messages[i];
      if (msg?.role !== 'user' || isVerificationRuntimeMessage(this, i)) continue;
      const text = typeof msg.content === 'string' ? msg.content
        : msg.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
      if (text.trim()) owned.push(text);
    }
    return owned;
  }

  public getMessageCount(): number {
    return this.messages.length;
  }

  /**
   * The message at `index`, read in place without copying the history (a
   * turn's rewind anchor keys its boundary by its last message); undefined
   * outside the conversation. Callers must not change it.
   */
  public getMessageAt(index: number): Readonly<Message> | undefined {
    return this.messages[index];
  }

  public removeMessagesAfter(count: number, options: { readonly preserveCompletedTools?: boolean } = {}): void {
    if (count < this.messages.length) {
      const treeNonSystemBefore = this.sessionTree.getMessages().filter((m) => m.role !== 'system').length;
      const streamingIdx = this.streamingMessageIndex;
      let keptPositions: Map<number, number> | undefined;
      let firstRemovedNonSysOffset = -1;
      const keptNonSysAfterFirstRemoved: Message[] = [];
      if (options.preserveCompletedTools) {
        // Tool batches are appended only after their results settle. Preserve
        // their exact call/result pairs: interrupting a later private answer
        // does not undo executed work. Unsent assistant drafts never become
        // saved answers, including drafts between completed tool batches.
        let through = count;
        for (let index = count; index < this.messages.length; index++) if (this.messages[index]?.role === 'tool') through = index + 1;
        const positions = new Map<number, number>();
        let nonSysIdx = 0;
        this.messages = this.messages.filter((message, index) => {
          const keep = index < count || message.role === 'user' || message.role === 'system'
            || index < through && (message.role === 'tool' || message.role === 'assistant' && !!message.toolCalls?.length);
          const isTreeTrackedNonSystem = message.role !== 'system' && index !== streamingIdx;
          if (isTreeTrackedNonSystem) {
            if (!keep && firstRemovedNonSysOffset === -1) {
              firstRemovedNonSysOffset = nonSysIdx;
            } else if (keep && firstRemovedNonSysOffset !== -1) {
              keptNonSysAfterFirstRemoved.push(message);
            }
            nonSysIdx++;
          }
          if (keep) positions.set(index, positions.size);
          return keep;
        });
        keptPositions = positions;
      } else this.messages.length = count;
      if (firstRemovedNonSysOffset !== -1 && keptNonSysAfterFirstRemoved.length > 0) {
        const toRewind = Math.max(0, treeNonSystemBefore - firstRemovedNonSysOffset);
        if (toRewind > 0) {
          this.sessionTree.navigateTo(this.findLeafBeforeRemovedMessages(toRewind));
        }
        for (const msg of keptNonSysAfterFirstRemoved) {
          this.sessionTree.appendMessage(msg);
        }
      } else {
        const remainingNonSystem = this.messages.filter((m) => m.role !== 'system').length;
        const toRewind = Math.max(0, treeNonSystemBefore - remainingNonSystem);
        if (toRewind > 0) {
          this.sessionTree.navigateTo(this.findLeafBeforeRemovedMessages(toRewind));
        }
      }
      this.streamingMessageIndex = -1;
      this._messagesRevision++;
      const positions = keptPositions;
      retainVerificationMessagePositions(this, original => positions ? positions.get(original) : original < count ? original : undefined);
    }
  }

  public markLastUserMessageCancelled(beforeCount = this.messages.length): void {
    for (let i = Math.min(beforeCount, this.messages.length) - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg?.role === 'user') {
        const before = { ...msg };
        (msg as { cancelled?: boolean }).cancelled = true;
        this._messagesRevision++;
        updateVerificationMessage(this, i, before, msg);
        return;
      }
    }
  }

  /** The text of the reply streaming now, or '' when none is. */
  public streamingReplyText(): string {
    const message = this.streamingMessageIndex >= 0 ? this.messages[this.streamingMessageIndex] : undefined;
    return message?.role === 'assistant' && typeof message.content === 'string' ? message.content : '';
  }

  /**
   * A reply the person interrupted: it never becomes a message (no request
   * reads it), but a display keeps showing what had arrived, marked as cut
   * off, after the turn it belonged to. A manager with no display keeps nothing.
   */
  public keepInterruptedReply(_content: string): void {}

  /** True while a reply is still arriving: the last assistant message is cut off until the stream ends. */
  public hasPartialReply(): boolean {
    return this.streamingMessageIndex >= 0;
  }

  public startStreamingBlock(): void {
    this.releaseHeldReply();
    this.messages.push({ role: 'assistant', content: '' });
    this.streamingMessageIndex = this.messages.length - 1;
    this._messagesRevision++;
  }

  public updateStreamingBlock(content: string): void {
    if (this.streamingMessageIndex < 0) return;
    const message = this.messages[this.streamingMessageIndex];
    if (message?.role === 'assistant') {
      message.content = content;
      this._messagesRevision++;
    }
  }

  public finalizeStreamingBlock(): void {
    let removed: number | undefined;
    if (this.streamingMessageIndex >= 0 && this.messages[this.streamingMessageIndex]?.role === 'assistant') {
      removed = this.streamingMessageIndex;
      this.messages.splice(this.streamingMessageIndex, 1);
    }
    this.streamingMessageIndex = -1;
    this._messagesRevision++;
    if (removed !== undefined) {
      const position = removed;
      retainVerificationMessagePositions(this, original => original === position ? undefined : original > position ? original - 1 : original);
    }
  }

  /**
   * The stream ended with an answer that is not a message yet (its completion
   * check is running): the block leaves the history like a finalized one, so
   * no request and no evidence reads it, while a display may keep showing it
   * until `releaseHeldReply`. A manager with no display just finalizes it.
   */
  public holdStreamingBlock(): void {
    this.finalizeStreamingBlock();
  }

  /** A held answer is no longer shown: it became a message, was withdrawn, or the turn ended. */
  public releaseHeldReply(): void {}

  public getMessageSnapshot(): ConversationMessageSnapshot[] {
    return cloneMessages(this.messages);
  }

  /** A copy of the last `count` messages only, for a reading that needs the recent exchange and not the history. */
  public getRecentMessageSnapshot(count: number): ConversationMessageSnapshot[] {
    return cloneMessages(this.messages.slice(-Math.max(0, count)));
  }

  /** The text of one message, read in place (no copy); undefined when the index is out of range or the content is not plain text. */
  public messageTextAt(index: number): string | undefined {
    const content = this.messages[index]?.content;
    return typeof content === 'string' ? content : undefined;
  }

  /**
   * The history itself, read in place: no copy. For a reader that walks the
   * history on every frame (the transcript display). The caller must not
   * change it and must not keep it past the step it is used in: any change
   * moves `revisionSource`, and a caller that holds results compares that.
   */
  public readMessagesInPlace(): readonly ConversationMessageSnapshot[] {
    return this.messages;
  }

  /** True when a system message satisfies the test; scans in place so a per-check liveness probe does not deep-copy the history. */
  public hasSystemMessage(test: (message: Readonly<Extract<ConversationMessageSnapshot, { role: 'system' }>>) => boolean): boolean {
    return this.messages.some((message) => message.role === 'system' && test(message));
  }

  /**
   * The history completion evidence is read from, and the revision it stands
   * at. Every change to the history (append, stream update, undo, branch,
   * compaction, load) moves the revision, and the message objects are this
   * manager's own (handed out only as copies), so "still the same history" is
   * an identity and an integer compare: no per-message walk, no copy and no
   * serialisation per check, whatever the transcript's length.
   */
  public captureMessageEvidence(): { snapshot: ConversationMessageSnapshot[]; native: boolean; assertCurrent: () => void; assertFinalized: (response: string) => void } {
    const messages = this.messages, revision = this.workRevision, snapshot = this.getMessageSnapshot, length = messages.length;
    const assertPrefix = () => {
      if (this.messages !== messages || this.getMessageSnapshot !== snapshot || messages.length < length) throw new TranscriptSourceChangedError();
    };
    // A notice for the person is not evidence: one appended after the capture changes nothing checked.
    const addedWork = () => messages.slice(length).filter(message => message.role !== 'system');
    const assertCurrent = () => {
      assertPrefix();
      if (this.workRevision !== revision || addedWork().length !== 0) throw new TranscriptSourceChangedError();
    };
    const assertFinalized = (response: string) => {
      assertPrefix();
      const added = addedWork();
      if (added.length === 0 && this.workRevision === revision) return;
      const final = added[0];
      if (added.length !== 1 || this.workRevision !== revision + 1 || final?.role !== 'assistant'
        || final.content !== response || final.toolCalls?.length) throw new TranscriptSourceChangedError();
    };
    assertCurrent();
    const result = snapshot.call(this); assertCurrent();
    return { snapshot: result, native: snapshot === nativeMessageSnapshot, assertCurrent, assertFinalized };
  }

  /**
   * The transcript event index: one record per message, built in one pass with
   * no copy and no model request, and reused until the history's revision moves.
   */
  public async getTranscriptEventIndex(options: TranscriptReadingOptions = {}): Promise<TranscriptEventIndex> {
    options.signal?.throwIfAborted();
    const revision = this._messagesRevision;
    let cached = this.transcriptIndex;
    if (cached?.revision !== revision) {
      cached = { revision, index: Object.freeze(await buildTranscriptEventIndex(this.messages)) };
      if (this._messagesRevision !== revision) throw new TranscriptSourceChangedError();
      this.transcriptIndex = cached;
    }
    options.assertCurrent?.();
    return cached.index;
  }

  public replaceMessagesForLLM(newMessages: ProviderMessage[]): void {
    const systemMessages = this.messages.filter((message) => message.role === 'system');
    // Measure pre-compaction token estimate BEFORE replacing `this.messages`.
    const estimatedBeforeTokens = Math.ceil(
      this.messages.reduce((sum, m) => {
        if (m.role === 'system') return sum;
        const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
        return sum + text.length;
      }, 0) / 4,
    );
    const kept = restoreKeptMessages(newMessages, this.getMessagesForLLM(), this.messages);
    archiveVerificationCompaction(this, this.getMessageSnapshot(), cloneMessages([...systemMessages, ...kept]));
    this.messages = [...systemMessages, ...kept];
    // Keep SessionTree strictly coherent with compacted history while preserving pre-compaction nodes in the DAG.
    const firstKept = kept[0];
    if (firstKept && firstKept.role === 'user') {
      const summaryText = typeof firstKept.content === 'string'
        ? firstKept.content
        : firstKept.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
      this.sessionTree.append({
        type: 'compaction',
        summary: summaryText,
        firstKeptEntryId: null,
        tokensBefore: estimatedBeforeTokens,
      });
      for (let i = 1; i < kept.length; i++) {
        this.sessionTree.appendMessage(kept[i]!);
      }
    } else if (kept.length === 0) {
      // Empty compacted history: move active leaf to root without deleting pre-compaction DAG nodes.
      this.sessionTree.navigateTo(null);
    } else {
      // Non-user first kept message: start a fresh root path in the DAG (preserving
      // pre-compaction nodes) rather than emitting a synthetic user message that would
      // desynchronize `sessionTree.getMessages()` from `this.messages`.
      this.sessionTree.navigateTo(null);
      for (const msg of kept) {
        this.sessionTree.appendMessage(msg);
      }
    }
    this.streamingMessageIndex = -1;
    // A turn undone before the rewrite no longer follows the history it was removed from.
    this.undoStack = [];
    this.undoLeaves = [];
    this._messagesRevision++;
  }

  /** Record a model/provider transition in the durable session DAG. */
  public recordModelChange(provider: string, model: string, thinkingLevel?: string): void {
    this.sessionTree.append({
      type: 'model_change',
      provider,
      model,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    });
    this._messagesRevision++;
  }

  public async compact(
    registry: ProviderRegistry,
    modelId: string,
    trigger: 'auto' | 'manual' = 'manual',
    provider?: string,
    context?: CompactionContext,
  ): Promise<CompactionReceipt | undefined> {
    return compactConversation(this, registry, modelId, trigger, provider, context);
  }

  public get title(): string {
    return this._title;
  }

  public set title(value: string) {
    this._title = String(value ?? '');
    this._titleSource = this._title.trim().length > 0 ? 'user' : 'system';
  }

  public getTitleSource(): ConversationTitleSource {
    return this._titleSource;
  }

  public setSystemTitle(value: string): void {
    if (this._titleSource === 'user') return;
    this._title = String(value ?? '');
    this._titleSource = 'system';
  }

  public resetAll(): void {
    resetVerificationArchives(this);
    this.hostInstructions.reset();
    this.messages = [];
    this._title = '';
    this._titleSource = 'system';
    this.branches.clear();
    this.branchLeaves.clear();
    this.currentBranch = 'main';
    this.sessionTree = new SessionTree();
    this.streamingMessageIndex = -1;
    this.undoStack = [];
    this.undoLeaves = [];
    this._messagesRevision++;
    this.#notifyReset();
  }

  public forkBranch(name?: string, force = false): string {
    const branchName = name?.trim() || `branch-${Date.now()}`;
    if (!force && this.branches.has(branchName)) {
      // The existing branch is kept, not overwritten; callers that report a
      // fork must check hasBranch first so they do not claim one was made.
      logger.warn('[conversation] fork skipped; a branch with this name already exists', { branch: branchName });
      return branchName;
    }
    const messages = cloneMessages(this.messages);
    forkVerificationArchive(this, branchName);
    this.branches.set(branchName, messages);
    this.branchLeaves.set(branchName, this.sessionTree.getActiveLeafId());
    return branchName;
  }

  public listBranches(): Array<{ name: string; messageCount: number; isCurrent: boolean }> {
    const result: Array<{ name: string; messageCount: number; isCurrent: boolean }> = [];
    const currentInMap = this.branches.has(this.currentBranch);
    if (!currentInMap) {
      result.push({ name: this.currentBranch, messageCount: this.messages.length, isCurrent: true });
    }
    for (const [name, messages] of this.branches) {
      result.push({ name, messageCount: messages.length, isCurrent: name === this.currentBranch });
    }
    return result;
  }

  public switchBranch(name: string): boolean {
    // The branch already in use: its live messages are newer than any stored
    // snapshot of it, so switching to it changes nothing (installing the
    // snapshot would replace the live conversation with an older one).
    if (name === this.currentBranch) return true;
    const stored = this.branches.get(name);
    if (!stored) return false;
    this.branches.set(this.currentBranch, cloneMessages(this.messages));
    this.branchLeaves.set(this.currentBranch, this.sessionTree.getActiveLeafId());
    const messages = cloneMessages(stored);
    switchVerificationArchive(this, name);
    this.messages = messages;
    for (const message of this.messages) if (message.role === 'system') this.presentStoredSystemMessage(message);
    this.currentBranch = name;
    if (this.branchLeaves.has(name)) {
      const targetLeaf = this.branchLeaves.get(name) ?? null;
      if (!this.sessionTree.navigateTo(targetLeaf)) {
        this.rebuildTreePathForActiveMessages(name);
      }
    } else {
      const labeled = this.sessionTree.listLabels().find((entry) => entry.label === name);
      if (labeled && this.sessionTree.navigateTo(labeled.targetId)) {
        this.branchLeaves.set(name, this.sessionTree.getActiveLeafId());
      } else {
        this.rebuildTreePathForActiveMessages(name);
      }
    }
    this.streamingMessageIndex = -1;
    // The undo stack holds turns removed from the branch just left; redoing
    // them onto another branch would put the owner's old request there.
    this.undoStack = [];
    this.undoLeaves = [];
    this._messagesRevision++;
    return true;
  }

  private rebuildTreePathForActiveMessages(branchName: string): void {
    this.sessionTree.navigateTo(null);
    for (const msg of this.messages) {
      if (msg.role !== 'system') this.sessionTree.appendMessage(msg);
    }
    this.branchLeaves.set(branchName, this.sessionTree.getActiveLeafId());
  }

  /** Whether a branch with this name has been saved (see forkBranch). */
  public hasBranch(name: string): boolean {
    return this.branches.has(name);
  }

  /**
   * Whether `mergeBranch(name)` can append the branch's own messages.
   *  - `ok`: the current history is a prefix of the branch (or the branch adds nothing).
   *  - `not-found`: no branch with that name.
   *  - `diverged`: both the current history and the branch grew past their shared
   *    prefix, so appending the branch tail would splice two different histories.
   */
  public checkBranchMerge(name: string): 'ok' | 'not-found' | 'diverged' {
    const stored = this.branches.get(name);
    if (!stored) return 'not-found';
    const common = this.sharedPrefixLength(stored);
    return common === this.messages.length || common === stored.length ? 'ok' : 'diverged';
  }

  /** Messages from the start that the current history and `other` hold identically. */
  private sharedPrefixLength(other: readonly Message[]): number {
    // The presentation is rebuilt on every branch switch, so it is not content.
    const content = (message: Message) => JSON.stringify(message, (key, value: unknown) => key === 'presentation' ? undefined : value);
    const limit = Math.min(this.messages.length, other.length);
    let index = 0;
    while (index < limit && content(this.messages[index]!) === content(other[index]!)) index++;
    return index;
  }

  public mergeBranch(name: string): boolean {
    const stored = this.branches.get(name);
    if (!stored) return false;
    const status = this.checkBranchMerge(name);
    if (status !== 'ok') {
      logger.warn('[conversation] branch merge refused; the branch and the current history diverged', { branch: name });
      return false;
    }
    const commonLength = this.sharedPrefixLength(stored);
    const toAppend = stored.slice(commonLength);
    if (toAppend.length === 0) return true;
    mergeVerificationArchive(this, name, commonLength, this.messages.length);
    const cloned = cloneMessages(toAppend);
    this.messages.push(...cloned);
    for (const msg of cloned) {
      if (msg.role !== 'system') this.sessionTree.appendMessage(msg);
    }
    this.branchLeaves.set(this.currentBranch, this.sessionTree.getActiveLeafId());
    // An undone turn belongs to the history it was removed from.
    this.undoStack = [];
    this.undoLeaves = [];
    this._messagesRevision++;
    return true;
  }

  /**
   * A restored line keeps its declared level, the level of its declared
   * runtime event, or the presentation saved with it; a line saved with none
   * of these shows as information. Restoring or branching asks no model about
   * any line.
   */
  private presentStoredSystemMessage(message: Extract<Message, { role: 'system' }>): void {
    message.presentation = message.notice ? noticePresentation(message.notice)
      : declaredNoticePresentation(message.content, message.runtimeEvent) ?? storedPresentation(message.presentation) ?? noticePresentation(INFO_NOTICE);
  }

  public getCurrentBranch(): string {
    return this.currentBranch;
  }

  /** Side branches and the open branch's name, for saving with a session; cheap when /branch was never used. */
  public branchState(): { branches: Record<string, Message[]>; currentBranch: string } {
    return { branches: cloneBranchMap(this.branches), currentBranch: this.currentBranch };
  }

  /** Access the append-only session DAG tree (all branches, summaries, labels, route/codemode state). */
  public getSessionTree(): SessionTree {
    return this.sessionTree;
  }

  /** Depth-first tree view of every branch node for `/tree` and WebUI branch maps. */
  public getTreeView(): SessionTreeViewNode[] {
    return this.sessionTree.getTreeView();
  }

  /**
   * Navigate the active branch to any historical node in the session DAG without
   * deleting abandoned paths. When `nodeId` is a user message and `editUserMessage`
   * is not disabled, moves to its parent and returns `prefillPrompt` so the UI
   * can place that prompt back in the composer to edit and fork in place.
   */
  public navigateToTreeNode(
    nodeId: string,
    options: {
      readonly summarizeAbandoned?: boolean | undefined;
      readonly customSummary?: string | undefined;
      readonly editUserMessage?: boolean | undefined;
    } = {},
  ): { readonly navigated: boolean; readonly branchSummary?: string | undefined; readonly prefillPrompt?: string | undefined } {
    const target = this.sessionTree.getEntry(nodeId);
    if (!target) return { navigated: false };
    const previousLeaf = this.sessionTree.getActiveLeafId();
    const isEditableUser = options.editUserMessage !== false
      && target.type === 'message'
      && target.message.role === 'user'
      && target.message.branchSummary !== true;
    const prefillPrompt = isEditableUser && target.type === 'message' && target.message.role === 'user'
      ? (typeof target.message.content === 'string'
        ? target.message.content
        : target.message.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n').trim())
      : undefined;
    const destinationLeaf = isEditableUser ? target.parentId : target.id;
    const abandoned = this.sessionTree.getAbandonedEntries(previousLeaf, destinationLeaf);

    if (!this.sessionTree.navigateTo(destinationLeaf)) return { navigated: false };

    let branchSummaryText: string | undefined;
    if (options.summarizeAbandoned && abandoned.length > 0 && previousLeaf !== null) {
      const summarized = summarizeAbandonedBranch(abandoned, { customSummary: options.customSummary });
      branchSummaryText = summarized.summary;
      this.sessionTree.append({
        type: 'branch_summary',
        fromId: previousLeaf,
        summary: summarized.summary,
        readFiles: summarized.files.readFiles,
        modifiedFiles: summarized.files.modifiedFiles,
      });
    }

    this.messages = this.sessionTree.getMessages();
    for (const message of this.messages) if (message.role === 'system') this.presentStoredSystemMessage(message);
    this.streamingMessageIndex = -1;
    this.undoStack = [];
    this.undoLeaves = [];
    this._messagesRevision++;
    return {
      navigated: true,
      ...(branchSummaryText !== undefined ? { branchSummary: branchSummaryText } : {}),
      ...(prefillPrompt !== undefined ? { prefillPrompt } : {}),
    };
  }

  /** Attach or clear (empty string) a durable label on a session tree entry. */
  public setNodeLabel(targetId: string, label: string): boolean {
    const updated = this.sessionTree.setLabel(targetId, label) !== null;
    if (updated) this._messagesRevision++;
    return updated;
  }

  /** List all durable labels recorded on the session tree. */
  public listNodeLabels(): SessionTreeLabelInfo[] {
    return this.sessionTree.listLabels();
  }

  /** Persist branch-scoped `codemode` key/value updates on the active branch. */
  public recordCodemodeStore(entries: Readonly<Record<string, unknown>>): void {
    this.sessionTree.append({ type: 'codemode_store', entries: structuredClone(entries) });
    this._messagesRevision++;
  }

  /** Read branch-scoped `codemode` key/value store for the active branch. */
  public getCodemodeStore(): Record<string, unknown> {
    return this.sessionTree.getActiveCodemodeStore();
  }

  /** Persist branch-scoped virtual-model routing state on the active branch. */
  public recordRouteState(routerId: string, state: unknown): void {
    this.sessionTree.append({ type: 'route_state', routerId, state: structuredClone(state) });
    this._messagesRevision++;
  }

  /** Read the latest branch-scoped routing state for `routerId` on the active branch. */
  public getRouteState(routerId: string): unknown {
    return this.sessionTree.getActiveRouteState(routerId);
  }

  public toJSON(): object {
    return {
      messages: cloneMessages(this.messages),
      timestamp: Date.now(),
      title: this._title,
      titleSource: this._titleSource,
      branches: cloneBranchMap(this.branches),
      currentBranch: this.currentBranch,
      tree: this.sessionTree.toState(),
    };
  }

  public fromJSON(data: {
    messages: Message[];
    branches?: Record<string, Message[]> | undefined;
    currentBranch?: string | undefined;
    title?: string | undefined;
    titleSource?: ConversationTitleSource | undefined;
    tree?: SessionTreeState | undefined;
  }): void {
    this.messages = cloneMessages(data.messages ?? []);
    for (const message of this.messages) if (message.role === 'system') this.presentStoredSystemMessage(message);
    this.hostInstructions.reset();
    this._title = typeof data.title === 'string' ? data.title : '';
    this._titleSource = data.titleSource === 'user' || data.titleSource === 'system'
      ? data.titleSource
      : (this._title ? 'user' : 'system');
    this.branches = restoreBranchMap(data.branches);
    this.branchLeaves.clear();
    this.currentBranch = data.currentBranch ?? 'main';
    this.sessionTree = data.tree && data.tree.entries.length > 0
      ? new SessionTree(data.tree)
      : SessionTree.migrateFromV2(
        this.messages,
        data.branches ? { branches: data.branches, currentBranch: this.currentBranch } : undefined,
      );
    this.branchLeaves.set(this.currentBranch, this.sessionTree.getActiveLeafId());
    restoreVerificationBranch(this, this.currentBranch);
    this.undoStack = [];
    this.undoLeaves = [];
    this.streamingMessageIndex = -1;
    this._messagesRevision++;
    this.#notifyReset();
  }
}

const nativeMessageSnapshot = ConversationManager.prototype.getMessageSnapshot;
const nativeMessageEvidence = ConversationManager.prototype.captureMessageEvidence;
/** Capture through the native implementation, even if an instance is extended. */
export function captureConversationEvidence(conversation: ConversationManager) {
  return nativeMessageEvidence.call(conversation);
}

export { parseDiffForApply } from './conversation-diff.js';
