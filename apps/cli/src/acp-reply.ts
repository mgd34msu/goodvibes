import { approvalChoices, isNotReached, newIdempotencyKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import { resolve } from 'node:path';
import {
  answerLimitText,
  askedBeforeReply,
  beforeQuestions,
  parseDiffLines,
  type ApprovalAnswer,
  type ApprovalChange,
  type ApprovalQuestion,
  type ApprovalRecord,
  type EventEnvelope,
  type SessionEvent,
} from '@goodvibes/contracts';
import { ANSWER_BEGINS_ANEW, GivenText, type GivenPiece } from '@goodvibes/contracts/partial-answer-text';
import type { TurnOutcome } from '@goodvibes/contracts/chunked-rpc';
import { PERMISSION_OPTIONS, type AcpHostFileChange, type AcpHostTurnHandler, type AcpPromptOutcome } from '@goodvibes/driver-acp';
import { acpToolKind } from './acp-tool-kinds.ts';
import { formatQuestionLines, takeQuestionLine } from './plugin-ui-events.ts';
import { folderOfSession } from './session-folder.ts';
import { StreamingDeltaDeduplicator } from './stream-dedup.ts';

type RunPrompt = Parameters<AcpHostTurnHandler['runPrompt']>;
export type AcpOutcome = Exclude<AcpPromptOutcome, void>;

/** The editor's side of one message. */
export interface AcpEditor {
  readonly onDelta: RunPrompt[2];
  readonly onToolUpdate?: RunPrompt[3];
  readonly extra?: RunPrompt[4];
}

/** What a reply has of the chat it is in. */
export interface AcpChatOfReply {
  /** The editor's side of its last message. */
  readonly editor: AcpEditor;
  /** The one whose text the editor got last with that message. */
  lastGiven: AcpReply | undefined;
  /** The cards the editor was asked about, by any reply of the chat. */
  readonly cardsAsked: Set<string>;
  /**
   * Puts a question into the editor's chat and gives the next message, or nothing when the question is over before. Ends with an
   * error when the user stops the reply instead. `answered` ends with the card of the question.
   */
  ask(text: string, answered: Promise<void>, signal: AbortSignal): Promise<string | undefined>;
}

/** A card the editor was asked about. */
interface AskedCard {
  readonly card: ApprovalRecord;
  /** Takes the question back. */
  readonly signal: AbortSignal;
  readonly answered: Promise<void>;
}

const ONCE_ONLINE = 'allow-once-online';
/** The answers for a command that runs without the network. The first one is what an editor takes that answers by itself. */
const OFFLINE_OPTIONS = PERMISSION_OPTIONS.flatMap((option) => (option.kind !== 'allow_once' ? [option] : [
  { ...option, name: 'Allow once, without the network' },
  { optionId: ONCE_ONLINE, name: 'Allow once, with the network', kind: option.kind },
]));

/** What an editor offers beside the answers of a question. */
const IN_CHAT = { optionId: 'in-chat', name: 'Write the answer in the chat', kind: 'allow_once' } as const;
const LEFT_OUT = { optionId: 'left-out', name: 'Leave this out', kind: 'reject_once' } as const;

const howToAnswer = (question: ApprovalQuestion): string => [
  question.multiSelect && question.options.length > 0 ? 'Several numbers, separated by commas, choose several.' : undefined,
  answerLimitText(question),
  `Your next message is the answer${question.options.length === 0 ? '' : question.allowText ? ', as a number or in your own words' : ', as a number'}. Just "n" declines.`,
  'You can also answer in the web app or the terminal app.',
].filter(Boolean).join(' ');

/** How long the reply has to end by itself once GoodVibes was told to stop it. */
const STOPS_WITHIN_MS = 1500;
const LOST = 'The connection to GoodVibes was lost during this reply.';
const WAITS_FOR_CONNECTION = '\n\nThere is no connection to GoodVibes. This goes on once it is back.\n\n';
const CUT_OFF = 'GoodVibes was restarted during this reply, and the reply does not go on by itself. Send a message and the agent goes on.';

const notShownText = (question: string): string =>
  `\n\nYour editor could not show this question: ${question}\nAnswer it in the web app or the terminal app, and the agent goes on.\n\n`;

/** What a change takes out and puts in, place by place, as an editor shows it. */
function changedTexts({ text, path }: ApprovalChange, cwd: string): AcpHostFileChange[] {
  const places: { path: string; readonly before: string[]; readonly after: string[] }[] = [];
  let file = path ?? '';
  for (const { kind, text: line } of parseDiffLines(text.split('\n'))) {
    if (kind === 'file') file = line;
    else if (kind === 'hunk') places.push({ path: resolve(cwd, file), before: [], after: [] });
    else {
      if (kind !== 'added') places.at(-1)?.before.push(line);
      if (kind !== 'removed') places.at(-1)?.after.push(line);
    }
  }
  return places.map(({ path: where, before, after }) => ({ path: where, oldText: before.join('\n'), newText: after.join('\n') }));
}

/**
 * One message from an editor, and the reply to it. The chat may work for the web app or another client too: only what
 * this message brought about goes to the editor and is stopped by it. It lasts over a broken connection and a restart
 * of GoodVibes.
 */
export class AcpReply {
  private answered = Promise.withResolvers<AcpOutcome>();
  /**
   * The editor has its answer, or its message has ended with a question in the chat. What the message still does is followed until
   * it has ended, so that it can be stopped.
   */
  private isAnswered = false;
  /** The editor has all there is, or was told that the reply was stopped or has failed. */
  isGiven = false;
  isOver = false;
  private failure: unknown;
  /** The message, once GoodVibes has it. */
  private messageId: string | undefined;
  private readonly sent = Promise.withResolvers<void>();
  private isQueued = false;
  /** The turn that replies. None while the message waits, or when the next turn is to go on with it. */
  private turnId: string | undefined;
  /** By reply, what the editor has of it. */
  private readonly given = new Map<string, GivenText>();
  private readonly thoughts = new StreamingDeltaDeduplicator();
  /** The editor has thoughts, and those that come now belong to another beginning. */
  private thinksAnew: boolean | undefined;
  /** What came while it isn't known how the reply stands. */
  private held: EventEnvelope[] | undefined = [];
  private isAsking = false;
  private mustAsk = false;
  /** The piece of text that was asked for what comes before it. */
  private lacking: string | undefined;
  private isCancelled = false;
  /** The queued message or the turn that GoodVibes was told to stop. */
  private stopped: string | undefined;
  /** By card, what takes the question about it back from the editor. */
  private readonly cardsAsked = new Map<string, AbortController>();
  private cards: readonly ApprovalRecord[] = [];
  private isAway = false;
  /** The tool calls the editor shows as running, with their titles. */
  private readonly running = new Map<string, string>();
  private unsubscribe: readonly (() => void)[] = [];

  constructor(
    private readonly client: GoodVibesClient,
    private readonly sessionId: string,
    private readonly chat: AcpChatOfReply,
  ) {}

  private get editor(): AcpEditor {
    return this.chat.editor;
  }

  /** Sends the message. Ends with what the editor is told of the end of the reply. */
  async send(content: string): Promise<AcpOutcome> {
    const { client, sessionId } = this;
    if (this.isCancelled) {
      this.isGiven = true;
      this.isOver = true;
      this.sent.resolve();
      this.answered.resolve({ outcome: 'cancelled' });
      return this.answered.promise;
    }
    this.subscribe();
    if (!this.isOver) {
      void client.call<{ readonly queued: boolean; readonly messageId: string; readonly turnId?: string }>(
        'turn.send',
        { sessionId, content },
        { idempotencyKey: newIdempotencyKey() },
      ).then(({ queued, messageId, turnId }) => {
        this.messageId = messageId;
        this.isQueued = queued;
        this.turnId = turnId;
        if (this.mustAsk) this.ask();
        else this.readHeld();
      }, (err: unknown) => this.fail(err)).finally(() => this.sent.resolve());
    }
    return this.answered.promise;
  }

  private subscribe(): void {
    const { client } = this;
    for (const stop of this.unsubscribe) stop();
    this.unsubscribe = [client.subscribeEvents((envelope) => this.read(envelope)), client.subscribeState((state) => this.readState(state))];
    this.readState(client.getState());
  }

  /** The editor's message has ended with a question in the chat. `takeUp` gives what comes from now on. */
  pause(): void {
    this.isAnswered = true;
    this.answered.resolve({ outcome: 'completed' });
  }

  /** The editor's next message is there: it gets what it has missed, and the reply goes on with it. */
  takeUp(): Promise<AcpOutcome> {
    if (this.failure !== undefined && this.messageId === undefined) {
      this.isGiven = true;
      return Promise.reject(this.failure);
    }
    const wasOver = this.isOver;
    this.isAnswered = false;
    this.isOver = false;
    this.answered = Promise.withResolvers<AcpOutcome>();
    this.ask();
    if (wasOver) this.subscribe();
    return this.answered.promise;
  }

  /** Stops the reply, or takes the message out of the queue. Ends when GoodVibes knows it, or at once when it can't be reached: then it is told later. */
  async cancel(): Promise<void> {
    if (this.isGiven) return;
    this.isCancelled = true;
    if (this.isAway) {
      void this.stop();
      this.answer({ outcome: 'cancelled' });
      return;
    }
    if (this.isAnswered) {
      await this.stop();
      return;
    }
    await Promise.race([this.stop(), this.answered.promise.catch(() => {})]);
    const timer = setTimeout(() => this.answer({ outcome: 'cancelled' }), STOPS_WITHIN_MS);
    timer.unref();
    void this.answered.promise.catch(() => {}).finally(() => clearTimeout(timer));
  }

  /** The editor doesn't wait any longer. */
  abort(): void {
    this.answer({ outcome: 'cancelled' });
  }

  private async stop(): Promise<void> {
    // Only the answer to the message tells which turn or queued message is this one's.
    await this.sent.promise;
    const what = this.isQueued ? this.messageId : this.turnId;
    if (this.isOver || what === undefined || what === this.stopped) return;
    this.stopped = what;
    const { client, sessionId } = this;
    await (this.isQueued
      ? client.call('queue.delete', { sessionId, itemId: what })
      : client.call('turn.cancel', { sessionId, turnId: what })).catch(() => {});
  }

  private answer(outcome: AcpOutcome): void {
    this.isGiven ||= !this.isAnswered;
    this.isAnswered = true;
    this.answered.resolve(outcome);
  }

  private end(outcome: AcpOutcome): void {
    this.endTools(outcome.outcome === 'completed' ? 'completed' : 'failed');
    this.answer(outcome);
    this.close();
  }

  /** What still ran when its turn ended got no result, or it was lost with the connection. */
  private endTools(status: 'completed' | 'failed'): void {
    for (const [callId, title] of this.running) {
      if (!this.isAnswered) this.editor.onToolUpdate?.({ callId, title, status });
    }
    this.running.clear();
  }

  private fail(err: unknown): void {
    this.failure = isNotReached(err) ? new Error(LOST, { cause: err }) : err;
    this.isGiven ||= !this.isAnswered;
    this.isAnswered = true;
    this.answered.reject(this.failure);
    this.close();
  }

  private close(): void {
    this.isOver = true;
    this.followNoLonger();
  }

  /** A question that still stands in the editor after the reply, such as one of an agent that works on, is followed until it is answered. */
  private followNoLonger(): void {
    if (!this.isOver || this.cardsAsked.size > 0) return;
    for (const stop of this.unsubscribe) stop();
    this.unsubscribe = [];
  }

  /** The turn that replies from now on. */
  private follow(turnId: string | undefined): void {
    if (turnId !== this.turnId) this.endTools('failed');
    this.isQueued = false;
    this.turnId = turnId;
    if (this.isCancelled) void this.stop();
  }

  private give(messageId: string, text: string, next: (given: GivenText) => GivenPiece): void {
    if (!text || this.isAnswered) return;
    const { lastGiven = this } = this.chat;
    this.chat.lastGiven = this;
    let given = this.given.get(messageId);
    if (!given) {
      if (this.given.size > 0 || lastGiven !== this) this.editor.onDelta('\n\n');
      given = new GivenText();
      this.given.set(messageId, given);
    }
    const piece = next(given);
    if (piece.isAnew) this.editor.onDelta(`\n\n${ANSWER_BEGINS_ANEW}\n\n`);
    if (piece.text) this.editor.onDelta(piece.text);
  }

  /** The rest of a reply that the editor has the beginning of. */
  private giveRest(messageId: string, content: string, mayBeAnother = false): void {
    this.give(messageId, content, (given) => given.rest(content, mayBeAnother));
  }

  private readState({ connection, approvals }: ReturnType<GoodVibesClient['getState']>): void {
    if (connection === 'disconnected') {
      this.takeQuestionsBack([]);
      if (!this.isOver) this.fail(new Error(LOST));
      return;
    }
    const wasAway = this.isAway;
    this.isAway = connection !== 'connected';
    if (this.isAway && !wasAway && !this.isOver) {
      if (this.isCancelled) this.answer({ outcome: 'cancelled' });
      if (!this.isAnswered) this.editor.extra?.onThinkingDelta?.(WAITS_FOR_CONNECTION);
      // The answer comes once the connection is back, and whatever happened until then is in it.
      this.ask();
    }
    // Answered elsewhere, or over with what asked.
    if (!this.isAway) this.takeQuestionsBack(approvals);
    if (this.isOver || approvals === this.cards) return;
    this.cards = approvals;
    this.askOpenCards();
  }

  /** Asks how the reply stands. Until that is known, what comes is held. */
  private ask(): void {
    this.held ??= [];
    this.mustAsk = this.isAsking || this.messageId === undefined;
    if (this.mustAsk) return;
    this.isAsking = true;
    this.client.call<TurnOutcome>('turn.outcome', { sessionId: this.sessionId, messageId: this.messageId }, { isRepeatable: true })
      .then((outcome) => this.goOnFrom(outcome), (err: unknown) => {
        this.isAsking = false;
        // A call gives up after a while without a connection. The editor waits for as long as it likes.
        if (isNotReached(err) && this.isAway) this.ask();
        else this.fail(err);
      });
  }

  private goOnFrom({ state, replies, error, isCutOff }: TurnOutcome): void {
    this.isAsking = false;
    if (this.isOver) return;
    for (const { messageId, content } of replies) this.giveRest(messageId, content, true);
    const turnId = replies.at(-1)?.turnId;
    if (turnId !== this.turnId) this.endTools('failed');
    switch (state) {
      case 'completed':
        this.end({ outcome: 'completed' });
        return;
      case 'failed':
        this.end({ outcome: 'failed', error: error ?? '' });
        return;
      case 'cancelled':
        this.end(isCutOff && !this.isCancelled ? { outcome: 'failed', error: CUT_OFF } : { outcome: 'cancelled' });
        return;
      case 'gone':
        this.end({ outcome: 'cancelled' });
        return;
      case 'running':
        this.follow(turnId);
        break;
      case 'waiting':
        // One that was paused, or stopped for an instruction, goes on in the next turn.
        if (replies.length > 0) this.follow(undefined);
        else this.isQueued = true;
    }
    if (this.mustAsk) this.ask();
    else this.readHeld();
  }

  private readHeld(): void {
    const { held = [] } = this;
    this.held = undefined;
    for (const envelope of held) this.read(envelope);
    this.askOpenCards();
  }

  private read(envelope: EventEnvelope): void {
    if (this.isOver || envelope.sessionId !== this.sessionId) return;
    if (this.held) this.held.push(envelope);
    else this.readNow(envelope);
  }

  private readNow(envelope: EventEnvelope): void {
    const { event } = envelope;
    if (this.isQueued) {
      if (event.type === 'queue.dequeued' && event.itemId === this.messageId) this.follow(event.turnId);
      else if (event.type === 'queue.deleted' && event.itemId === this.messageId) this.end({ outcome: 'cancelled' });
      return;
    }
    // Paused elsewhere, it goes on in another turn once it is resumed.
    if (event.type === 'turn.started' && (this.turnId === undefined || event.goesOnFrom === this.turnId)) this.follow(event.turnId);
    const ofTurn = 'turnId' in event ? event.turnId : undefined;
    if (this.turnId !== undefined && ofTurn !== undefined && ofTurn !== this.turnId) return;
    const { editor } = this;
    switch (event.type) {
      case 'turn.started':
        if (!this.thoughts.process(envelope)) return;
        this.given.get(event.assistantMessageId)?.beginsAnew();
        if (this.thinksAnew === false) this.thinksAnew = true;
        return;
      case 'turn.delta':
        this.giveDelta(event, envelope);
        return;
      case 'turn.thinking_delta': {
        const thought = this.isAnswered ? null : this.thoughts.process(envelope);
        if (thought?.event.type !== 'turn.thinking_delta') return;
        editor.extra?.onThinkingDelta?.(`${this.thinksAnew ? '\n\n' : ''}${thought.event.delta}`);
        this.thinksAnew = false;
        return;
      }
      case 'turn.tool_call':
        if (this.isAnswered) return;
        this.running.set(event.tool.callId, event.tool.label);
        editor.onToolUpdate?.({ callId: event.tool.callId, title: event.tool.label, kind: acpToolKind(event.tool.toolName), status: 'in_progress', isStart: true });
        return;
      case 'turn.tool_result':
        if (this.isAnswered) return;
        editor.onToolUpdate?.({
          callId: event.callId,
          title: this.running.get(event.callId) ?? event.detail ?? event.callId,
          status: event.status === 'done' ? 'completed' : 'failed',
          ...(event.error ? { error: event.error } : {}),
        });
        this.running.delete(event.callId);
        return;
      case 'turn.completed':
        this.giveRest(event.assistantMessageId, event.content);
        this.end({ outcome: 'completed' });
        return;
      case 'turn.failed':
        this.end({ outcome: 'failed', error: event.error });
        return;
      case 'turn.cancelled':
        this.giveRest(event.assistantMessageId, event.partialContent);
        // Stopped for an instruction sent from elsewhere, it goes on with that in the next turn.
        if (event.isSteered) this.follow(undefined);
        else if (event.isCutOff) this.ask();
        else if (!event.isPaused) this.end({ outcome: 'cancelled' });
    }
  }

  private giveDelta({ assistantMessageId, delta, offset }: Extract<SessionEvent, { type: 'turn.delta' }>, envelope: EventEnvelope): void {
    const has = this.given.get(assistantMessageId)?.end ?? 0;
    const at = offset ?? has;
    const piece = `${assistantMessageId} ${at}`;
    // What comes before it is not here. Asked for once, it either is there afterwards or can't be had.
    if (at > has && this.lacking !== piece && !this.isAnswered) {
      this.lacking = piece;
      this.ask();
      this.held?.push(envelope);
      return;
    }
    const fresh = delta.slice(Math.max(0, has - at));
    this.give(assistantMessageId, fresh, (given) => given.next(fresh));
  }

  /** Whether a card is of this reply: of its turn, or of an agent that works for this chat. */
  private isOwn({ sessionId, turnId }: ApprovalRecord): boolean {
    if (sessionId === this.sessionId) return turnId === this.turnId;
    const { sessions } = this.client.getState();
    const seen = new Set<string>();
    for (let at: string | undefined = sessionId; at !== undefined && !seen.has(at); at = sessions.find(({ id }) => id === at)?.parentSessionId ?? undefined) {
      if (at === this.sessionId) return true;
      seen.add(at);
    }
    return false;
  }

  private askOpenCards(): void {
    if (this.held || this.isQueued || this.turnId === undefined || this.isAnswered) return;
    for (const card of this.cards) {
      if (card.status !== 'pending' || this.chat.cardsAsked.has(card.id) || !this.isOwn(card)) continue;
      const takenBack = new AbortController();
      this.cardsAsked.set(card.id, takenBack);
      this.chat.cardsAsked.add(card.id);
      const answered = Promise.withResolvers<void>();
      void this.askEditor({ card, signal: takenBack.signal, answered: answered.promise }).catch((err: unknown) => {
        // The answer didn't get through. A card that is still open once the connection is back is asked about again.
        if (isNotReached(err)) this.forget(card.id);
        this.followNoLonger();
      }).finally(answered.resolve);
    }
  }

  private forget(cardId: string): void {
    this.cardsAsked.delete(cardId);
    this.chat.cardsAsked.delete(cardId);
  }

  /** The editor needs no answer any more to the questions about cards that are not in `open`. */
  takeQuestionsBack(open: readonly ApprovalRecord[]): void {
    for (const [cardId, takenBack] of this.cardsAsked) {
      if (open.some(({ id }) => id === cardId)) continue;
      this.forget(cardId);
      takenBack.abort();
    }
    this.followNoLonger();
  }

  /** Asks the questions of a card one after the other. */
  private async askQuestions(asked: AskedCard, questions: readonly ApprovalQuestion[]): Promise<void> {
    const { card: { id: approvalId }, signal } = asked;
    const answers: ApprovalAnswer[] = [];
    for (const index of questions.keys()) {
      const answer = await this.askQuestion(asked, questions, index);
      if (answer === undefined || signal.aborted || this.isCancelled) return;
      if (answer === 'declined') {
        await this.client.call('approval.resolve', { approvalId, approved: false, reason: 'A question needs an answer' });
        return;
      }
      answers.push(answer);
    }
    await this.client.call('approval.resolve', { approvalId, approved: true, answers, reason: 'Answered via ACP client' });
  }

  /** Nothing when it is over, or the editor can't show it any more: then its card stays open. */
  private async askQuestion(asked: AskedCard, questions: readonly ApprovalQuestion[], index: number): Promise<ApprovalAnswer | 'declined' | undefined> {
    const { card, signal, answered } = asked;
    const question = questions[index]!;
    // An editor can only offer one choice out of a list. Several of them, and a text, are for the chat.
    const choices = question.multiSelect ? [] : question.options.map(({ label }, i) => ({ optionId: `choice-${i}`, name: label, kind: 'allow_once' as const }));
    const options = [
      ...choices,
      ...(choices.length === 0 || question.allowText ? [IN_CHAT] : []),
      ...(question.required === false ? [LEFT_OUT] : []),
    ];
    if (options.length > 1 || choices.length > 0) {
      const title = [
        index === 0 ? beforeQuestions(card) : undefined,
        `${questions.length > 1 ? `Question ${index + 1} of ${questions.length}: ` : ''}${question.question}`,
      ].filter(Boolean).join('\n');
      const picked = await this.editor.extra?.requestPermission?.({ sessionId: this.sessionId, toolCallId: card.callId, title, signal, kind: 'other', options });
      if (signal.aborted || this.isCancelled) return undefined;
      const position = choices.findIndex(({ optionId }) => optionId === picked?.optionId);
      if (position >= 0) return { options: [position] };
      if (picked?.optionId === LEFT_OUT.optionId) return { options: [] };
      if (picked && picked.optionId !== IN_CHAT.optionId) return 'declined';
      // One that the editor could not show goes into the chat as well, as long as the editor shows what comes there.
      if (!picked && this.isGiven) return undefined;
    }
    const lines = formatQuestionLines({
      summary: card.summary,
      questions: questions.map(({ header, question: text, options: offered }) => ({ header, question: text, options: offered })),
    }, index);
    let problem: string | undefined;
    for (;;) {
      const line = await this.chat.ask([problem, lines.join('\n'), howToAnswer(question)].filter(Boolean).join('\n\n'), answered, signal);
      if (line === undefined) return undefined;
      const step = takeQuestionLine({ id: card.id, questions: [question] }, new Map(), line);
      if (step.kind === 'send') return step.answers?.[0] ?? 'declined';
      problem = step.kind === 'invalid' ? step.reason : undefined;
    }
  }

  /** The card stays open when nobody answers it in the editor: until it is answered elsewhere, or the reply is stopped. */
  private async askEditor(asked: AskedCard): Promise<void> {
    const { card, signal } = asked;
    if (card.questions?.length) {
      await this.askQuestions(asked, card.questions);
      return;
    }
    const isRun = card.riskClass === 'exec' || card.riskClass === 'admin';
    const known = acpToolKind(card.toolName);
    // Only a command goes out as one; a card GoodVibes judges names no kind.
    const isCommand = card.detailKind === 'command' || (!card.detailKind && isRun);
    const title = [askedBeforeReply(card), card.summary].filter(Boolean).join('\n');
    const decision = await this.editor.extra?.requestPermission?.({
      sessionId: this.sessionId,
      toolCallId: card.callId,
      title,
      signal,
      kind: known !== 'other' ? known : isRun ? 'execute' : card.riskClass === 'write' ? 'edit' : card.riskClass === 'network' ? 'fetch' : 'read',
      ...(card.detail ? { rawInput: isCommand ? { command: card.detail } : { detail: card.detail } } : {}),
      ...(card.change ? { changes: changedTexts(card.change, folderOfSession(this.client, card.sessionId, process.cwd())) } : {}),
      scopes: approvalChoices(card),
      ...(card.networkIsolated ? { options: OFFLINE_OPTIONS } : {}),
    });
    if (!decision) {
      if (!signal.aborted) this.editor.extra?.onThinkingDelta?.(notShownText(title));
      return;
    }
    await this.client.call('approval.resolve', {
      approvalId: card.id,
      approved: decision.approved,
      scope: decision.scope,
      ...(decision.approved && decision.optionId === ONCE_ONLINE ? { allowNetworkOnce: true } : {}),
      ...(decision.approved ? { reason: 'Approved via ACP client' } : {}),
    });
  }
}
