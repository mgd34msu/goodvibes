/**
 * What the user set for the models of the outside programs: in a conversation, and what is remembered of
 * it for each program and model.
 */
import {
  acpSelection,
  arrangeModels,
  carryOptions,
  chosenValue,
  droppedLine,
  findOption,
  findProgramModel,
  HISTORY_AS_TEXT,
  historyBudget,
  isLeftToProgram,
  LARGE_CONTEXT,
  LEFT_TO_PROGRAM,
  namedOption,
  optionsOf,
  optionsSettingKey,
  OptionValueSchema,
  PROGRAM_NAMES,
  takesValue,
  THINKING_OPTION,
  valueInWords,
  valuesOf,
  withValue,
  type ModelOption,
  type OptionValue,
  type ProgramModels,
  type ProgramRef,
  type SessionRecord,
} from '@goodvibes/contracts';
import { usableChoice, type DriverChoice, type HarnessProviderService } from '@goodvibes/driver-core';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { ProgramAccounts } from './program-accounts.ts';

const MAX_REMEMBERED_MODELS = 100;

/** What was last set for one model, or for the program's own default. */
interface Remembered {
  readonly model?: string | undefined;
  readonly options: readonly OptionValue[];
}

export interface OptionChange {
  readonly id: string;
  /** `null` leaves it to the program again. */
  readonly value: string | boolean | null;
}

/** The values as a driver takes them: the thinking level apart from all else. */
export function asDriverChoice(values: readonly OptionValue[]): DriverChoice {
  const thinking = chosenValue(values, THINKING_OPTION);
  return {
    ...(typeof thinking === 'string' ? { reasoningEffort: thinking } : {}),
    options: values.filter(({ id }) => id !== THINKING_OPTION),
  };
}

function bareModel(model: string | undefined): string | undefined {
  return acpSelection(model).model?.replace(LARGE_CONTEXT, '');
}

export class ModelChoices {
  constructor(
    private readonly sink: EventSink,
    private readonly engine: SessionEngine,
    private readonly lists: Pick<HarnessProviderService, 'savedModels'>,
    private readonly accounts: Pick<ProgramAccounts, 'models'>,
  ) {}

  /** What a new conversation starts with: what was last set for the model, or else for the program. */
  forNewSession(program: ProgramRef, model: string | undefined): readonly OptionValue[] {
    if (program.driverId === 'native') return [];
    const remembered = this.remembered(program);
    const [last] = remembered;
    const own = remembered.find((entry) => entry.model === bareModel(model));
    if (own || !last) return own?.options ?? [];
    return carryOptions({ values: last.options, from: this.optionsFor(program, last.model), to: this.optionsFor(program, model) }).values;
  }

  /**
   * Another model for a conversation, or another program. Gives what it has set then, and a line on
   * what the user had chosen and no longer has.
   */
  move(session: SessionRecord, next: ProgramRef & { readonly model: string | undefined }): {
    readonly options: readonly OptionValue[];
    readonly notice?: string | undefined;
  } {
    const program = this.programOf(session);
    if (next.driverId !== program.driverId || next.acpAgentId !== program.acpAgentId) {
      return { options: this.forNewSession(next, next.model) };
    }
    if (next.driverId === 'native' || next.model === session.model) return { options: session.options ?? [] };
    const from = this.optionsFor(program, session.model);
    const { values, dropped } = carryOptions({
      values: valuesOf(session, from),
      from,
      to: this.optionsFor(next, next.model),
      remembered: this.remembered(next).find((entry) => entry.model === bareModel(next.model))?.options,
    });
    return {
      options: values,
      ...(dropped.length > 0 ? { notice: droppedLine(this.nameOf(next, next.model), dropped) } : {}),
    };
  }

  /** The user sets something for a conversation's model. */
  choose(session: SessionRecord, changes: readonly OptionChange[]): readonly OptionValue[] {
    const program = this.programOf(session);
    if (program.driverId === 'native') throw new Error("GoodVibes' own agent has no such options.");
    const known = this.optionsFor(program, session.model);
    let values = valuesOf(session, known);
    for (const { id, value } of changes) {
      const option = findOption(known, id);
      const isLeft = value === null || (known !== undefined && id === THINKING_OPTION && isLeftToProgram(value, option));
      const next = !isLeft ? value : id === THINKING_OPTION ? LEFT_TO_PROGRAM : null;
      if (next !== null && !isLeft && known && !(option && takesValue(option, next))) {
        throw new Error(`${this.nameOf(program, session.model)} does not have ${valueInWords(option, { id, value: next })}.`);
      }
      values = withValue(values, id, next);
    }
    this.remember(program, session.model, values);
    return values;
  }

  /**
   * What of a message's values its model still has. An agent's options depend on each other, so there
   * the running session decides.
   */
  lost(session: SessionRecord, model: string | undefined, values: readonly OptionValue[]): readonly OptionValue[] {
    const program = this.programOf(session);
    if (program.driverId === 'acp' || program.driverId === 'antigravity') return [];
    return usableChoice(asDriverChoice(values), this.optionsFor(program, model)).refused;
  }

  /** Takes values that no longer count out of the conversation. Gives the line to say about it, once. */
  leaveOut(
    sessionId: string,
    model: string | undefined,
    refused: readonly OptionValue[],
    why: 'does not have' | 'did not take',
  ): string | undefined {
    const session = this.sink.getSession(sessionId);
    if (!session || session.status === 'closed' || session.model !== model) return undefined;
    const program = this.programOf(session);
    const known = this.optionsFor(program, model);
    const { reasoningEffort, ...others } = this.engine.getSessionOverrides(sessionId) ?? {};
    /** `goodvibes run --effort` puts the level over the one the chat has. */
    const isLevelOnTop = ({ id, value }: OptionValue): boolean => id === THINKING_OPTION && value === reasoningEffort;
    const ofChat = refused.filter(({ id, value }) => chosenValue(valuesOf(session, known), id) === value);
    const gone = refused.filter((value) => ofChat.includes(value) || isLevelOnTop(value));
    if (gone.length === 0) return undefined;
    if (gone.some(isLevelOnTop)) this.engine.setSessionOverrides(sessionId, Object.keys(others).length > 0 ? others : undefined);
    if (ofChat.length > 0) {
      const isLeft = ({ id }: OptionValue): boolean => !ofChat.some((value) => value.id === id);
      this.engine.updateSession(sessionId, { options: (session.options ?? []).filter(isLeft) });
      this.store(program, this.remembered(program).map((entry) =>
        entry.model === bareModel(model) ? { ...entry, options: entry.options.filter(isLeft) } : entry));
    }
    const list = this.listOf(program);
    return droppedLine(this.nameOf(program, model), gone.map((value) => valueInWords(namedOption(list, model, value.id), value)), why);
  }

  /** How much of the conversation goes along as text when a program did not hold it. */
  historyTokens(session: SessionRecord): number {
    return historyBudget(this.sink.getSetting<unknown>(HISTORY_AS_TEXT.key, null), this.contextWindowOf(session));
  }

  /** How many tokens the model of an outside program takes, when its list says so. */
  contextWindowOf(session: SessionRecord): number | undefined {
    const program = this.programOf(session);
    return program.driverId === 'native' ? undefined : findProgramModel(this.listOf(program).models, session.model)?.contextWindow;
  }

  programOf(session: SessionRecord): ProgramRef {
    const { id, driverId, model } = session;
    if (driverId !== 'acp') return { driverId };
    return { driverId, acpAgentId: this.engine.getSessionOverrides(id)?.acpAgentId?.trim() || acpSelection(model).acpAgentId };
  }

  private listOf(program: ProgramRef): ProgramModels {
    const list = this.lists.savedModels(program.driverId, program);
    return { ...list, models: arrangeModels(list.models, this.accounts.models(program), true) };
  }

  private optionsFor(program: ProgramRef, model: string | undefined): readonly ModelOption[] | undefined {
    const list = this.listOf(program);
    return list.checkedAt === undefined ? undefined : optionsOf(list, model);
  }

  nameOf(program: ProgramRef, model: string | undefined): string {
    const named = program.driverId === 'native' ? model?.slice(model.lastIndexOf('/') + 1) : bareModel(model);
    return findProgramModel(this.listOf(program).models, model)?.displayName
      ?? named
      ?? (program.driverId === 'acp' ? 'This agent' : PROGRAM_NAMES[program.driverId]);
  }

  /** Newest first. */
  private remembered({ driverId, acpAgentId }: ProgramRef): readonly Remembered[] {
    const stored = this.sink.getSetting<unknown>(optionsSettingKey(driverId, acpAgentId), []);
    return (Array.isArray(stored) ? stored : []).flatMap((entry: unknown): Remembered[] => {
      if (!entry || typeof entry !== 'object') return [];
      const { model, options } = entry as Record<string, unknown>;
      const values = OptionValueSchema.array().safeParse(options);
      return values.success ? [{ ...(typeof model === 'string' ? { model } : {}), options: values.data }] : [];
    });
  }

  private remember(program: ProgramRef, model: string | undefined, options: readonly OptionValue[]): void {
    const named = bareModel(model);
    this.store(program, [
      { ...(named === undefined ? {} : { model: named }), options },
      ...this.remembered(program).filter((entry) => entry.model !== named),
    ].slice(0, MAX_REMEMBERED_MODELS));
  }

  private store({ driverId, acpAgentId }: ProgramRef, remembered: readonly Remembered[]): void {
    this.sink.setSetting(optionsSettingKey(driverId, acpAgentId), remembered);
  }
}
