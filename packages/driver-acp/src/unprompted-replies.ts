/**
 * What an agent does between two prompts, because something it waited for has ended or a wake-up was due.
 * It is kept until there is a turn to show it in. Only agents that are known to go on by themselves have
 * this: in version 1 of the protocol nothing says that a report belongs to no prompt.
 */
import { ownTurnName, type OwnTurnCause } from '@goodvibes/contracts';
import type { DriverOwnTurn, DriverSessionOptions } from '@goodvibes/driver-core';
import type { AcpHelper, AcpLongWork } from './open-turn.ts';
import { asRecord, messageChunkText } from './protocol.ts';
import { acpFinalStatus, commandInTitle, type AcpToolCallState } from './tool-display.ts';

type Report = Readonly<Record<string, unknown>>;

/** A request of the agent that waits for the turn. */
interface KeptRequest {
  /** Puts it to the user in the turn that runs now. */
  readonly ask: () => void;
  readonly refuse: () => void;
}

type Kept = { readonly update: Report } | KeptRequest;

export interface AcpOwnReply {
  readonly kept: readonly Kept[];
  /** The agent has said that it is done, has gone on with a prompt, or is gone. */
  readonly isOver: boolean;
  readonly error?: Error | undefined;
}

interface OwnReply extends AcpOwnReply {
  kept: Kept[];
  readonly causes: OwnTurnCause[];
  isAsked: boolean;
  isOver: boolean;
  error?: Error | undefined;
}

/** After a Stop the agent can still say something; it is done once nothing has come for this long. */
const QUIET_MS = 3_000;
const MAX_ENDED = 32;

/** Whether an agent of version 1 goes on by itself, by the name it gives itself. */
export function acpGoesOnByItself(answer: Report | null): boolean {
  const { name, title } = asRecord(answer?.['agentInfo']) ?? {};
  return [name, title].some((said) => typeof said === 'string' && /hermes|copilot/iu.test(said));
}

/** For an agent that does not say what it does beside its reply: the turn is held by a step that runs. */
export const NO_LONG_WORK: AcpLongWork = {
  watchPrompt: () => ({ outcome: () => undefined }),
  outlivesPrompt: () => 'command',
  helperCall: () => undefined,
  helpers: async () => [],
  hasPendingReply: async () => false,
  unseenWork: async () => undefined,
  usedModel: async () => undefined,
};

const RESULTS = { done: 'finished', error: 'failed', cancelled: 'cancelled' } as const;

function endedCall(call: AcpToolCallState): OwnTurnCause {
  const status = acpFinalStatus(call.status);
  const { exitCode, exit_code: older } = asRecord(call.rawOutput) ?? {};
  const code = [exitCode, older].find((value) => typeof value === 'number');
  return {
    kind: call.kind === 'execute' ? 'command' : 'task',
    result: status ? RESULTS[status] : 'unknown',
    ...ownTurnName(commandInTitle(call.title ?? '', call.kind) ?? call.label),
    ...(code !== undefined ? { exitCode: code } : {}),
  };
}

export function endedHelper({ callId, title, report }: AcpHelper): OwnTurnCause {
  return { kind: 'helper', result: report ? 'finished' : 'unknown', ...ownTurnName(title), callId };
}

/** Text, or a step that has ended. A step that only runs, a plan or a count of tokens can come at any time. */
function isSign(update: Report): boolean {
  switch (update['sessionUpdate']) {
    case 'agent_message_chunk':
      return messageChunkText(update) !== '';
    case 'tool_call':
    case 'tool_call_update':
      return acpFinalStatus(String(update['status'])) !== undefined;
    default:
      return false;
  }
}

function isRequest(kept: Kept): kept is KeptRequest {
  return 'ask' in kept;
}

export class AcpOwnReplies {
  private own: OwnReply | undefined;
  private ended: OwnTurnCause[] = [];
  /** Until when nothing the agent says is shown; each word of it moves this on. */
  private quietAt: number | undefined;

  constructor(private readonly host: {
    readonly onOwnTurn: NonNullable<DriverSessionOptions['onOwnTurn']>;
    /** The helpers that have ended since they were looked at last. */
    readonly endedHelpers: () => Promise<readonly OwnTurnCause[]>;
    /** `undefined` for an agent that does not say: of that one, silence is the end. */
    readonly isAtWork: () => boolean | undefined;
  }) {}

  get isWaiting(): boolean {
    return this.own?.isAsked === true;
  }

  /** A step of an earlier turn that ran on has ended. `isAwaited`: the agent goes on with what came of it. */
  noteEnded(call: AcpToolCallState, isAwaited: boolean): void {
    if (this.own?.isAsked) this.own.causes.push(endedCall(call));
    else this.ended = [...this.ended, endedCall(call)].slice(-MAX_ENDED);
    if (isAwaited && !this.isIgnored()) this.askForTurn(this.goOn());
  }

  /** Takes a report that comes while no turn runs. */
  keep(update: Report): void {
    if (this.isIgnored()) return;
    // The line of a monitor, which some agents repeat as if they had said it.
    if (update['sessionUpdate'] === 'agent_message_chunk' && messageChunkText(update).startsWith('<monitor-event')) return;
    const own = this.goOn();
    const callId = update['toolCallId'];
    const known = callId === undefined ? -1 : own.kept.findIndex((kept) => !isRequest(kept) && kept.update['toolCallId'] === callId);
    const before = own.kept[known];
    // A command can report each line it prints. A report only names what has changed.
    if (before && !isRequest(before)) {
      own.kept[known] = { update: { ...before.update, ...update, sessionUpdate: before.update['sessionUpdate'] } };
    } else own.kept.push({ update });
    if (isSign(update)) this.askForTurn(own);
  }

  /** Whether the request waits for a turn. Otherwise it is to be handled now. */
  keepRequest(request: KeptRequest): boolean {
    if (this.isIgnored()) return false;
    const own = this.goOn();
    own.kept.push(request);
    this.askForTurn(own);
    return true;
  }

  /** The agent has said that it does nothing now, or it is gone. */
  over(error?: Error): void {
    this.quietAt = undefined;
    if (!this.own || this.own.isOver) return;
    this.own.error = error;
    for (const { refuse } of this.endOwn(this.own)) refuse();
  }

  /** A prompt goes out: what comes from now on is its turn's. That one also asks what the agent waits to be told. */
  promptSending(): readonly KeptRequest[] {
    this.quietAt = undefined;
    this.ended = [];
    return this.own ? this.endOwn(this.own) : [];
  }

  /** Hands the reply over to the turn that shows it. */
  take(): AcpOwnReply | undefined {
    const { own } = this;
    this.own = undefined;
    return own;
  }

  /** The agent was stopped. What it still says about that work is not shown. */
  stopped(): void {
    const isAtWork = this.host.isAtWork();
    if (isAtWork !== false) this.quietAt = isAtWork ? Number.POSITIVE_INFINITY : Date.now() + QUIET_MS;
  }

  private isIgnored(): boolean {
    if (this.quietAt === undefined) return false;
    if (Date.now() < this.quietAt) {
      this.quietAt = Math.max(this.quietAt, Date.now() + QUIET_MS);
      return true;
    }
    this.quietAt = undefined;
    return false;
  }

  private goOn(): OwnReply {
    this.own ??= { kept: [], causes: [], isAsked: false, isOver: false };
    this.own.isOver = false;
    return this.own;
  }

  /** What no turn was asked for goes with it. Returns the requests that still wait. */
  private endOwn(own: OwnReply): readonly KeptRequest[] {
    const requests = own.kept.filter(isRequest);
    own.kept = own.kept.filter((kept) => !isRequest(kept));
    own.isOver = true;
    if (!own.isAsked) this.own = undefined;
    return requests;
  }

  private askForTurn(own: OwnReply): void {
    if (own.isAsked) return;
    own.isAsked = true;
    own.causes.push(...this.ended.splice(0));
    const turn: DriverOwnTurn = {
      now: () => (this.own === own
        ? { reason: { isHeld: true, causes: own.causes.length > 0 ? own.causes : [{ kind: 'program', result: 'unknown' }] } }
        : undefined),
      onDropped: () => {
        if (this.own !== own) return;
        if (!own.isOver) this.stopped();
        for (const { refuse } of this.endOwn(own)) refuse();
        this.own = undefined;
      },
    };
    void this.host.endedHelpers().catch(() => []).then((helpers) => {
      own.causes.push(...helpers);
      this.host.onOwnTurn(turn);
    });
  }
}
