/**
 * The answers to what the user says in calls. Another model than that of the chat can give them, and the next typed message
 * goes to the chat's own model again. Both know everything that was said.
 */
import { randomUUID } from 'node:crypto';
import {
  AnsweringModelsSchema,
  acpSelection,
  programKey,
  VOICE_SETTINGS,
  type InsteadOf,
  type SessionRecord,
} from '@goodvibes/contracts';
import { CALL_NOTE, cutShortNote, type SaidInCall } from '@goodvibes/contracts/call-notes';
import type { EventSink, TurnExecutionContext } from '@goodvibes/kernel';
import type { DaemonLiveServices } from './daemon-context.ts';
import type { ModelChoices } from './model-choices.ts';
import { sessionOrDefaultModel } from './turn-driver.ts';

/** A turn, and how much the model is to think in it when that was chosen for this turn only. */
export interface AnsweredTurn extends TurnExecutionContext {
  readonly effort?: string | undefined;
}

/** The id of a message that came out of a call says so, as another machine may be the one that answers it. */
const FROM_CALL = 'call-';

type Turn = Pick<TurnExecutionContext, 'turnId' | 'userMessageId'> & { readonly session: Pick<SessionRecord, 'id'> };

export class AnswersInCalls {
  /** What was said in calls that other machines have, by the ids of the messages. What is perhaps not over yet goes by its chat. */
  private readonly elsewhere = new Map<string, SaidInCall>();

  constructor(
    private readonly sink: EventSink,
    private readonly live: Pick<DaemonLiveServices, 'assistant' | 'voice'>,
    private readonly modelChoices: ModelChoices,
    /** Writes something into a chat that is no message. */
    private readonly note: (sessionId: string, id: string, text: string) => void,
  ) {}

  /** The id for a message that is about to go out of a call. Its reply can begin before the sender hears of it. */
  newMessage(): string {
    return `${FROM_CALL}${randomUUID()}`;
  }

  /** Whether this message was said in a call. */
  isSpoken(messageId: string): boolean {
    return messageId.startsWith(FROM_CALL);
  }

  /** The turn as it is answered in a call, when it is one of a message that was said there. */
  forTurn(turn: TurnExecutionContext): AnsweredTurn | undefined {
    return this.isSpoken(turn.userMessageId) ? this.withChosen(turn) : undefined;
  }

  /** The turn on the model that was chosen for calls. Nothing when the chat's own model answers it as it is. */
  withChosen(turn: TurnExecutionContext): AnsweredTurn | undefined {
    const { session, options = [] } = turn;
    const program = this.modelChoices.programOf(session);
    const key = programKey(program.driverId, program.acpAgentId);
    const chosen = this.ofAssistant(session.id)?.[key] ?? this.ofAll()[key];
    if (!chosen || (chosen.model === undefined && chosen.effort === undefined)) return undefined;
    const { model = session.model, effort } = chosen;
    if (model === session.model) return effort === undefined ? undefined : { ...turn, effort };
    const moved = this.modelChoices.move({ ...session, options: [...options] }, { ...program, model });
    return { ...turn, session: { ...session, model }, options: moved.options, effort };
  }

  private ofAssistant(sessionId: string): ReturnType<AnswersInCalls['ofAll']> | undefined {
    const { assistant } = this.live;
    return assistant?.isChat(sessionId) ? assistant.settings.answering ?? undefined : undefined;
  }

  private ofAll() {
    return AnsweringModelsSchema.safeParse(this.sink.getSetting<unknown>(VOICE_SETTINGS.answering, {})).data ?? {};
  }

  /** The model that answers this turn, by its name. */
  private nameOf(session: SessionRecord): string {
    const model = acpSelection(sessionOrDefaultModel(this.sink, session)).model;
    return model === undefined ? 'The model of the chat' : this.modelChoices.nameOf(this.modelChoices.programOf(session), model);
  }

  /** The call it was said in is on another machine. */
  isSaidElsewhere(messageOrChat: string, said: SaidInCall): void {
    this.elsewhere.set(messageOrChat, said);
  }

  /**
   * What the agent has to be told in this turn of the call its message came from.
   * @param isAhead the turn may never come, so it isn't told yet
   */
  noteFor({ session, turnId, userMessageId }: Turn, isAhead: boolean): string | undefined {
    const said = this.elsewhere.get(isAhead ? session.id : userMessageId);
    if (!said) return this.live.voice?.calls.noteFor(session.id, turnId, isAhead);
    return said.heard === undefined ? CALL_NOTE : `${CALL_NOTE}\n\n${cutShortNote(said.heard)}`;
  }

  /** Whoever is on the call hears that the model for calls can't answer right now. On another machine they read it in the chat. */
  tellInstead({ session: by, turnId, userMessageId }: Turn & { readonly session: SessionRecord }, of: SessionRecord, why: string): void {
    const instead: InsteadOf = { of: this.nameOf(of), by: this.nameOf(by), why };
    if (this.elsewhere.has(userMessageId)) this.note(by.id, `instead-${turnId}`, `${instead.by} answers instead of ${instead.of}: ${why}`);
    else this.live.voice?.calls.tellInstead(by.id, instead);
  }

  /** The agent has this message. */
  isAnswered(messageId: string): void {
    this.elsewhere.delete(messageId);
  }
}
