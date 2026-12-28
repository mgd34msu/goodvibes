/**
 * When a turn is over, for an agent whose work goes on after it has answered a prompt: commands and
 * helpers hold the turn, the agent replies by itself once they are done, and a prompt it finished
 * without answering is ended by its own record of the conversation.
 */
import { unrefTimer } from '@goodvibes/contracts';
import type { RanCommand } from '@goodvibes/driver-core';
import { messageChunkText } from './protocol.ts';
import { acpFinalStatus, type AcpToolCallState } from './tool-display.ts';

/** Why a prompt failed that the agent answered as if it had gone well. */
export interface AcpPromptFailure {
  readonly message: string;
  /** The agent cannot go on with this conversation: the next message begins a new one with the history. */
  readonly losesConversation?: boolean | undefined;
  /** What to send, once a turn, to have the agent go on where it was. */
  readonly goOnWith?: string | undefined;
}

/** Made right before a prompt goes out. */
export interface AcpPromptWatch {
  /**
   * What the agent's record says of the prompt. `isUnanswered`: the agent has fallen silent without an
   * answer; only then 'completed' says that the reply is whole.
   */
  outcome(stopReason: string, isUnanswered?: boolean): AcpPromptFailure | 'completed' | undefined;
}

export interface AcpHelper {
  /** The call that started it. */
  readonly callId: string;
  readonly title: string;
  readonly isWorking: boolean;
  /** What it told the agent last. */
  readonly report?: string | undefined;
  /** Gives the commands it has run and wasn't asked for yet, when the agent keeps a record of them. */
  readonly readRan?: (() => Promise<readonly RanCommand[]>) | undefined;
}

/** What the agent does beside its reply, and where it says so. */
export interface AcpLongWork {
  /** A prompt that only adds to a running turn is given, as `turnStart`, what was made for the turn's first one. */
  watchPrompt(sessionId: string, turnStart: AcpPromptWatch | undefined): AcpPromptWatch;
  /**
   * A running call that goes on after the prompt is answered: a command, one that is not meant to end,
   * such as a server, or a wake that is still to come.
   */
  outlivesPrompt(call: AcpToolCallState): 'command' | 'daemon' | 'wake' | undefined;
  /** A call that starts helpers, or one that can wake or end them. */
  helperCall(callId: string): 'starts' | 'changes' | undefined;
  /** The helpers at work, and those of `calls` that no longer are. */
  helpers(sessionId: string, calls: ReadonlySet<string>): Promise<readonly AcpHelper[]>;
  /** Whether the agent is about to reply once more, to a message of a helper or a command. */
  hasPendingReply(sessionId: string): Promise<boolean>;
  /** Work the agent does not report at all. `marks` change as it goes on. */
  unseenWork(sessionId: string, startedAt: number): Promise<AcpUnseenWork | undefined>;
  /** The model that wrote the last reply. */
  usedModel(sessionId: string): Promise<string | undefined>;
}

export interface AcpUnseenWork {
  readonly isBusy: boolean;
  readonly marks: readonly string[];
}

const TIMES = {
  /** After the last of the work, for what the agent still says about it. */
  settleMs: 3_000,
  /** The same while a reply has begun and not ended. */
  openReplyMs: 2 * 60_000,
  /** From the end of a reply until a prompt that has no answer is looked into. */
  unansweredMs: 10_000,
  /** How long a command that reports nothing holds the turn. */
  commandMs: 30 * 60_000,
  readMs: 5_000,
};
const HELPER_POLLS_MS = [1_000, 2_000, 5_000] as const;

export interface OpenTurnHost {
  readonly work: AcpLongWork;
  readonly sessionId: string;
  readonly startedAt: number;
  /** The calls of the turn as last reported, by id. */
  readonly calls: ReadonlyMap<string, AcpToolCallState>;
  /** Whether the agent waits for an answer of the user. */
  readonly isAsking: () => boolean;
  readonly heardAt: () => number;
  /** Whether a command of an earlier turn still runs. */
  readonly hasEarlierCommand: () => boolean;
  /** The agent ends each reply with a `usage_update`. Of any other, a text may be the end. */
  readonly tellsReplyEnd: boolean;
  /** A helper that a call of this turn has started is at work. */
  readonly noteHelper: (helper: AcpHelper) => void;
  readonly showHelper: (helper: AcpHelper) => void;
  /** The turn ends without this command. `isExpected`: the agent still waits for it. */
  readonly leaveCommand: (callId: string, isExpected: boolean) => void;
  readonly finish: (how: { readonly isCancelled: boolean; readonly needsNewProgram: boolean }) => void;
}

async function within<T>(work: Promise<T>, ms: number, otherwise: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(otherwise), ms); });
  try {
    return await Promise.race([work.catch(() => otherwise), late]);
  } finally {
    clearTimeout(timer);
  }
}

export class OpenTurn {
  private readonly times: typeof TIMES;
  private firstWatch: AcpPromptWatch | undefined;
  private watch: AcpPromptWatch | undefined;
  private prompts = 0;
  private isAnswered = false;
  private wasCancelled = false;
  private isOver = false;
  /** The agent has said something since its last reply ended. */
  private isReplyOpen = false;
  /** Helpers of this turn by the call that started them, and whether each was seen at work. */
  private readonly helpers = new Map<string, boolean>();
  private readonly left = new Set<string>();
  private reading: Promise<void> = Promise.resolve();
  private endTimer: ReturnType<typeof setTimeout> | undefined;
  private checkTimer: ReturnType<typeof setTimeout> | undefined;
  private commandTimer: ReturnType<typeof setTimeout> | undefined;
  private helperTimer: ReturnType<typeof setTimeout> | undefined;
  private quietPolls = 0;
  private checks = 0;

  constructor(private readonly host: OpenTurnHost, times: Partial<typeof TIMES> = {}) {
    this.times = { ...TIMES, ...times };
  }

  /** The agent has answered, and the turn goes on for what it still does. */
  get isHeld(): boolean {
    return this.isAnswered && !this.isOver;
  }

  get hasHelpers(): boolean {
    return this.helpers.size > 0;
  }

  /** Call right before a prompt goes out. */
  promptSending(): void {
    this.watch = this.host.work.watchPrompt(this.host.sessionId, this.firstWatch);
    this.firstWatch ??= this.watch;
    this.prompts += 1;
    this.isAnswered = false;
    this.wasCancelled = false;
    this.stopEnding();
    this.stopChecking();
  }

  /** Call instead for a turn the agent began by itself: only what it still does holds that one. */
  wentOnByItself(): void {
    this.isAnswered = true;
    this.isReplyOpen = !this.host.tellsReplyEnd;
    this.watchCommands();
    this.endSoon();
    void this.readHelpers(false);
  }

  outcome(stopReason: string): AcpPromptFailure | undefined {
    const outcome = this.watch?.outcome(stopReason);
    return outcome === 'completed' ? undefined : outcome;
  }

  unansweredOutcome(): AcpPromptFailure | 'completed' | undefined {
    return this.watch?.outcome('end_turn', true);
  }

  unseenWork(): Promise<AcpUnseenWork | undefined> {
    return within(this.host.work.unseenWork(this.host.sessionId, this.host.startedAt), this.times.readMs, undefined);
  }

  /** Whether the row of a finished call stays open, because the helper it started is still at work. */
  holdsRow(callId: string): boolean {
    return !this.isOver && this.helpers.has(callId);
  }

  /** Takes a report of the agent. Call after the call it is about is in `host.calls`. */
  heard(update: Readonly<Record<string, unknown>>): void {
    if (this.isOver) return;
    const kind = update['sessionUpdate'];
    if (kind === 'usage_update') {
      void this.replyEnded();
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') this.noteHelperCall(String(update['toolCallId'] ?? ''));
    if (this.isOutput(update)) {
      this.isReplyOpen = this.host.tellsReplyEnd || kind !== 'agent_message_chunk';
      this.stopChecking();
    }
    this.endSoon();
  }

  /** A request of the agent was answered, and it goes on with that. */
  requestAnswered(): void {
    if (this.isOver) return;
    this.isReplyOpen = true;
    this.stopChecking();
    this.endSoon();
  }

  /** The agent has answered the prompt sent last, and nothing failed. */
  async promptAnswered(wasCancelled: boolean): Promise<void> {
    this.stopChecking();
    this.isAnswered = true;
    this.wasCancelled = wasCancelled;
    const prompt = this.prompts;
    const isCurrent = (): boolean => !this.isOver && this.prompts === prompt;
    await this.readHelpers(true);
    if (!isCurrent()) return;
    const isWaiting = this.isWaiting();
    const wasSteered = prompt > 1;
    const repliesAgain = !wasCancelled && (!isWaiting || wasSteered) && await this.hasPendingReply(false);
    if (!isCurrent()) return;
    if (!isWaiting && !repliesAgain) {
      // Nobody stopped it: when the program ends now, that is why.
      if (wasCancelled) this.endIn(this.times.settleMs, false);
      else this.finish();
      return;
    }
    if (repliesAgain) this.isReplyOpen = true;
    this.watchCommands();
    this.endSoon();
  }

  close(): void {
    this.isOver = true;
    this.stopEnding();
    this.stopChecking();
    clearTimeout(this.commandTimer);
    clearTimeout(this.helperTimer);
  }

  private finish(needsNewProgram = false): void {
    if (this.isOver) return;
    this.leave(this.running('daemon'), false);
    this.close();
    this.host.finish({ isCancelled: this.wasCancelled, needsNewProgram });
  }

  private hasPendingReply(whenUnknown: boolean): Promise<boolean> {
    return within(this.host.work.hasPendingReply(this.host.sessionId), this.times.readMs, whenUnknown);
  }

  private later(ms: number, then: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(then, ms);
    unrefTimer(timer);
    return timer;
  }

  private isOutput(update: Readonly<Record<string, unknown>>): boolean {
    switch (update['sessionUpdate']) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        return messageChunkText(update) !== '';
      case 'tool_call_update': {
        // Lines a command prints in the background do not mean that the agent has begun to speak again.
        const { status } = update;
        const call = this.host.calls.get(String(update['toolCallId'] ?? ''));
        return this.isReplyOpen || (status !== undefined && status !== 'in_progress') || !call || !this.isCommandAtWork(call);
      }
      case 'tool_call':
      case 'plan':
      case 'compaction_update':
        return true;
      default:
        return false;
    }
  }

  private isRunning(call: AcpToolCallState): boolean {
    // `pending` is a call that was announced and may never be made, so nobody waits for it.
    return call.status !== 'pending' && !acpFinalStatus(call.status);
  }

  private isCommandAtWork(call: AcpToolCallState): boolean {
    if (!this.isRunning(call)) return false;
    const what = this.host.work.outlivesPrompt(call);
    return what !== undefined && what !== 'wake';
  }

  private running(what: 'command' | 'daemon'): readonly string[] {
    return [...this.host.calls].flatMap(([id, call]) => (
      this.isRunning(call) && !this.left.has(id) && this.host.work.outlivesPrompt(call) === what ? [id] : []
    ));
  }

  /** Whether something the agent still does holds the turn after its answer. */
  private isWaiting(withoutCommands = false): boolean {
    if (this.host.isAsking() || this.helpers.size > 0) return true;
    return [...this.host.calls].some(([id, call]) => {
      if (!this.isRunning(call) || this.left.has(id)) return false;
      const what = this.host.work.outlivesPrompt(call);
      return what === 'wake' || (what === 'command' && !withoutCommands);
    });
  }

  /** Whether anything at all is open that explains why a prompt has no answer. */
  private isBusy(): boolean {
    return this.host.isAsking() || this.helpers.size > 0
      || [...this.host.calls.values()].some((call) => !acpFinalStatus(call.status) && !this.isCommandAtWork(call));
  }

  // --- The end ---------------------------------------------------------------------------------

  private async replyEnded(): Promise<void> {
    this.isReplyOpen = false;
    await this.readHelpers(true);
    if (this.isOver) return;
    this.endSoon();
    this.checkSoon();
  }

  private stopEnding(): void {
    clearTimeout(this.endTimer);
    this.endTimer = undefined;
  }

  private endSoon(): void {
    this.stopEnding();
    if (this.isOver || !this.isAnswered || this.isWaiting()) return;
    if (this.isReplyOpen) this.endIn(this.times.openReplyMs, false);
    else this.endIn(this.times.settleMs, true);
  }

  private endIn(ms: number, asksForReply: boolean): void {
    this.stopEnding();
    const timer = this.later(ms, () => {
      void (async () => {
        const repliesAgain = asksForReply && await this.hasPendingReply(false);
        if (this.isOver || this.endTimer !== timer || this.isWaiting()) return;
        if (!repliesAgain) {
          this.finish();
          return;
        }
        this.isReplyOpen = true;
        this.endSoon();
      })();
    });
    this.endTimer = timer;
  }

  /** Lets go of commands that have reported nothing for half an hour, when nothing else holds the turn. */
  private watchCommands(): void {
    if (this.commandTimer) return;
    let quietSince = Date.now();
    const look = (): void => {
      if (this.isOver) return;
      const now = Date.now();
      quietSince = Math.max(quietSince, this.host.heardAt());
      const left = quietSince + this.times.commandMs - now;
      if (left <= 0) {
        const commands = this.running('command');
        if (commands.length > 0 && !this.isWaiting(true)) {
          this.leave(commands, false);
          this.finish();
          return;
        }
        // Something else holds the turn: the silence counts anew once that is over.
        quietSince = now;
      }
      this.commandTimer = this.later(left > 0 ? left : this.times.commandMs, look);
    };
    look();
  }

  private leave(commands: readonly string[], isExpected: boolean): void {
    for (const id of commands) {
      this.left.add(id);
      this.host.leaveCommand(id, isExpected);
    }
  }

  // --- A prompt that gets no answer --------------------------------------------------------------

  private stopChecking(): void {
    clearTimeout(this.checkTimer);
    this.checks += 1;
  }

  private checkSoon(): void {
    this.stopChecking();
    if (this.isOver || this.isAnswered || this.isReplyOpen || this.isWaiting(true) || this.isBusy()) return;
    const check = this.checks;
    this.checkTimer = this.later(this.times.unansweredMs, () => { void this.checkPrompt(check); });
  }

  private async checkPrompt(check: number): Promise<void> {
    const isCurrent = (): boolean => !this.isOver && !this.isAnswered && !this.isReplyOpen && this.checks === check;
    const unseen = await this.unseenWork();
    if (!isCurrent()) return;
    await this.readHelpers(true);
    if (!isCurrent() || this.isWaiting(true) || this.isBusy()) return;
    if (this.unansweredOutcome() !== 'completed') return;
    if (await this.hasPendingReply(true)) return;
    if (!isCurrent() || this.isBusy()) return;
    const commands = this.running('command');
    if (commands.length > 0 || this.running('daemon').length > 0 || this.host.hasEarlierCommand()) {
      this.leave(commands, true);
      this.finish();
      return;
    }
    // A new program would end that work.
    if (!unseen) this.finish(true);
  }

  // --- Helpers -----------------------------------------------------------------------------------

  private noteHelperCall(callId: string): void {
    const what = this.host.work.helperCall(callId);
    const status = acpFinalStatus(this.host.calls.get(callId)?.status ?? '');
    if (what === 'changes' && status) void this.readHelpers(false);
    if (what !== 'starts') return;
    if (status === 'error' || status === 'cancelled') this.helpers.delete(callId);
    else if (!this.helpers.has(callId)) {
      this.helpers.set(callId, false);
      this.pollHelpers();
    }
  }

  private pollHelpers(): void {
    if (this.helperTimer || this.isOver || this.helpers.size === 0) return;
    const pause = HELPER_POLLS_MS[Math.min(this.quietPolls, HELPER_POLLS_MS.length - 1)]!;
    this.helperTimer = this.later(pause, () => {
      const before = [...this.helpers.keys()].join('\n');
      void this.readHelpers(false).then(() => {
        this.helperTimer = undefined;
        this.quietPolls = [...this.helpers.keys()].join('\n') === before ? this.quietPolls + 1 : 0;
        this.pollHelpers();
      });
    });
  }

  /**
   * Reads which helpers are at work. One that was never seen at work may not be on record yet, so it
   * only counts as done once the reply has ended.
   */
  private readHelpers(isReplyOver: boolean): Promise<void> {
    const read = this.reading.then(async () => {
      if (this.isOver) return;
      const asked = new Set(this.helpers.keys());
      const found = await this.host.work.helpers(this.host.sessionId, asked).catch(() => []);
      if (this.isOver) return;
      const wasWaiting = this.isWaiting();
      const byCall = new Map(found.map((helper) => [helper.callId, helper]));
      for (const callId of asked) {
        const wasSeen = this.helpers.get(callId);
        const helper = byCall.get(callId);
        const call = this.host.calls.get(callId);
        if (wasSeen === undefined || (call && !acpFinalStatus(call.status))) continue;
        if (helper?.isWorking) {
          this.helpers.set(callId, true);
          this.host.noteHelper(helper);
        } else if (wasSeen || isReplyOver) {
          this.helpers.delete(callId);
          this.host.showHelper(helper ?? { callId, title: call?.label ?? '', isWorking: false });
        }
      }
      for (const helper of found) {
        // One from an earlier turn, or one that was told to go on.
        if (!helper.isWorking || this.helpers.has(helper.callId)) continue;
        this.helpers.set(helper.callId, true);
        this.host.showHelper(helper);
      }
      this.pollHelpers();
      if (wasWaiting && !this.isWaiting()) this.endSoon();
    });
    this.reading = read.catch(() => {});
    return this.reading;
  }
}
