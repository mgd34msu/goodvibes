/**
 * What a session of an ACP agent can be set to: its model, the options of that model, and the mode. The
 * agent names all of it when the session opens and again whenever something changes.
 */
import {
  CONTEXT_OPTION,
  countsAt,
  firstChars,
  MODE_OPTION,
  SPEED_OPTION,
  takesValue,
  THINKING_OPTION,
  type AutonomyLevel,
  type ModelChoice,
} from '@goodvibes/contracts';
import {
  chosenValue,
  usableChoice,
  type DriverChoice,
  type DriverModelInfo,
  type DriverModelList,
  type ModelOption,
  type OptionValue,
} from '@goodvibes/driver-core';
import { acpModeChanges, acpModeLevel, acpSessionModes, acpWorkMode, type AcpModeChange, type AcpSessionModes } from './level-modes.ts';
import { AcpRequestError, asRecord } from './protocol.ts';

type Fields = Readonly<Record<string, unknown>>;

const MAX_OPTIONS = 16;
const MAX_CHOICES = 64;
const MAX_NAME_CHARS = 256;
const MAX_DESCRIPTION_CHARS = 1_024;
/** Ids that mean something of their own in GoodVibes, whatever the agent calls its options. */
const OWN_IDS: ReadonlySet<string> = new Set([THINKING_OPTION, MODE_OPTION, SPEED_OPTION, CONTEXT_OPTION]);

interface Choice {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
  readonly group?: string;
}

/** One option as the agent has it. Without a `configId` it is the mode, which `session/set_mode` changes. */
interface AgentOption {
  readonly option: ModelOption;
  readonly configId: string | undefined;
  readonly current: string | boolean | undefined;
}

function configOptions(setup: Fields): readonly Fields[] {
  return (Array.isArray(setup['configOptions']) ? setup['configOptions'] : []).flatMap((entry: unknown): Fields[] => {
    const option = asRecord(entry);
    return option ? [option] : [];
  });
}

/** The select option a session offers under one of these categories; agents name the option as they like. */
function selectOption(setup: Fields, ...categories: readonly string[]): Fields | undefined {
  const selects = configOptions(setup).filter((option) => typeof option['id'] === 'string' && Array.isArray(option['options']));
  return selects.find(({ category }) => categories.includes(String(category))) ?? selects.find(({ id }) => categories.includes(String(id)));
}

/** The choices of a select option, with the name of the group each is in. */
function selectChoices(option: Fields | undefined): readonly Choice[] {
  const listed = Array.isArray(option?.['options']) ? option['options'] : [];
  return listed.flatMap((entry: unknown) => {
    const outer = asRecord(entry);
    const grouped = Array.isArray(outer?.['options']) ? outer['options'] : undefined;
    const group = grouped && typeof outer?.['name'] === 'string' ? outer['name'] : undefined;
    return (grouped ?? [entry]).flatMap((raw: unknown): Choice[] => {
      const { value, name, description } = asRecord(raw) ?? {};
      if (typeof value !== 'string') return [];
      return [{
        value,
        name: typeof name === 'string' && name.trim() ? name : value,
        ...(typeof description === 'string' && description.trim() ? { description } : {}),
        ...(group ? { group } : {}),
      }];
    });
  });
}

function describe(name: unknown, fallback: string, description: unknown): { readonly name: string; readonly description?: string } {
  return {
    name: firstChars(typeof name === 'string' && name.trim() ? name.trim() : fallback, MAX_NAME_CHARS),
    ...(typeof description === 'string' && description.trim() ? { description: firstChars(description.trim(), MAX_DESCRIPTION_CHARS) } : {}),
  };
}

function toChoices(choices: readonly Choice[], current: unknown, fromLevel?: (id: string) => AutonomyLevel | undefined): readonly ModelChoice[] {
  const usable = choices.filter(({ value }) => value.length <= MAX_NAME_CHARS);
  const shown = usable.slice(0, MAX_CHOICES);
  const inForce = usable.slice(MAX_CHOICES).find(({ value }) => value === current);
  return [...shown, ...(inForce ? [inForce] : [])].map(({ value, name, description }) => {
    const level = fromLevel?.(value);
    return { id: value, ...describe(name, value || 'None', description), ...(level ? { fromLevel: level } : {}) };
  });
}

/** The models a session offers: its model select option, or else `models.availableModels`. */
export function offeredModels(setup: Fields): { readonly models: readonly DriverModelInfo[]; readonly current: string | undefined } {
  const select = selectOption(setup, 'model');
  const listed = asRecord(setup['models']);
  const current = select ? select['currentValue'] : listed?.['currentModelId'];
  const available = Array.isArray(listed?.['availableModels']) ? listed['availableModels'] : [];
  const offered = new Map<string, DriverModelInfo>();
  const choices = select
    ? selectChoices(select)
    : available.flatMap((entry: unknown): Choice[] => {
        const { modelId, name } = asRecord(entry) ?? {};
        return typeof modelId === 'string' ? [{ value: modelId, name: typeof name === 'string' && name.trim() ? name : modelId }] : [];
      });
  for (const { value, name, group } of choices) {
    if (value.trim()) offered.set(value, { id: value, displayName: name, ...(group ? { providerId: group, providerName: group } : {}) });
  }
  return { models: [...offered.values()], current: typeof current === 'string' ? current : undefined };
}

export interface AcpSettingsInput {
  /** What the agent is called. */
  readonly name: string;
  readonly level: AutonomyLevel;
  /** The mode in which the agent reviews its own requests. Such an agent has no modes for the user to pick. */
  readonly autoMode: string | undefined;
  /** Someone other than the user writes here: the mode is that of Low at most, whatever the user picked. */
  readonly isNonOwner: boolean;
  /** The mode a reopened conversation was in before GoodVibes set one. */
  readonly earlierMode: string | undefined;
  /** The agent's refusal of a model is the answer, in its own words, also for one it did not list. */
  readonly decidesOnModels: boolean;
  /** Whether a model can also be set by a request of its own. */
  readonly hasModelRequest: () => boolean;
  /** Sends a request about this session; the answer is in the form of version 1. */
  readonly request: (method: string, params: Fields) => Promise<unknown>;
  /** The session or its program has ended: a failure is not about what was asked. */
  readonly isGone: () => boolean;
  /** Told what the session offers, and the model it is on. */
  readonly onOffer: (offer: DriverModelList, current: string | undefined) => void;
}

export class AcpSessionSettings {
  /** The state as last reported. */
  private setup: Fields = {};
  private reports = 0;
  /** Nothing in the session was set by GoodVibes, now or in an earlier run. */
  private isUntouched = false;
  private hasSetModel = false;
  private hadOptions = false;
  /** What an option was at before GoodVibes set it, and what it was set to. */
  private readonly changed = new Map<string, { readonly before: string | boolean | undefined; readonly now: string | boolean }>();
  /** The mode the agent was in before GoodVibes set one. */
  private ownMode: string | undefined;
  /** The mode was last set with this choice of the user's. */
  private modeSetFor: { readonly picked: string | undefined } | undefined;
  private refused: readonly OptionValue[] = [];

  constructor(private readonly input: AcpSettingsInput) {
    this.ownMode = input.earlierMode;
  }

  /** The session has opened. */
  open(setup: unknown, isNew: boolean): void {
    this.isUntouched = isNew;
    this.take(asRecord(setup) ?? {});
  }

  /** The agent reports a change by itself. */
  report(setup: Fields): void {
    this.reports += 1;
    this.take(setup);
  }

  /** The agent has gone into another mode by itself. */
  reportMode(mode: unknown): void {
    if (typeof mode === 'string') this.report({ modes: { ...asRecord(this.setup['modes']), currentModeId: mode } });
  }

  get modes(): AcpSessionModes {
    return acpSessionModes({ ...this.setup });
  }

  /** For reopening the conversation; undefined while the agent is in a mode of its own. */
  get earlierMode(): string | undefined {
    return this.ownMode;
  }

  /** What the agent did not take since the last call. */
  takeRefused(): readonly OptionValue[] {
    const { refused } = this;
    this.refused = [];
    return refused;
  }

  /**
   * Sets the model, then its options, then the mode of the level. Setting one can change what the agent
   * offers of the others.
   */
  async apply(model: { readonly id: string; readonly isPicked: boolean } | undefined, chosen: DriverChoice): Promise<void> {
    const isListed = offeredModels(this.setup).models.some(({ id }) => id === model?.id);
    let failure = model && isListed ? await this.tryModel(model.id) : undefined;
    await this.applyOptions(chosen);
    if (model && (!isListed || failure)) {
      // Another option, such as the provider, can have changed the list.
      failure = await this.tryModel(model.id);
      if (failure && model.isPicked && this.input.decidesOnModels) throw failure;
      if (failure && model.isPicked && offeredModels(this.setup).models.length > 0) {
        throw new Error(`${this.input.name} does not have the model ${model.id} in this conversation. Pick another one.`, { cause: failure });
      }
      if (!failure) await this.applyOptions(chosen);
    }
    await this.applyMode(chosen);
  }

  /** What the agent said when it did not take the model. */
  private async tryModel(id: string): Promise<Error | undefined> {
    if (offeredModels(this.setup).current === id) return undefined;
    try {
      const configId = selectOption(this.setup, 'model')?.['id'] ?? 'model';
      try {
        await this.set(String(configId), id);
      } catch (err) {
        if (this.input.isGone() || !this.input.hasModelRequest()) throw err;
        await this.input.request('session/set_model', { modelId: id });
        this.setup = { ...this.setup, models: { ...asRecord(this.setup['models']), currentModelId: id } };
      }
      this.hasSetModel = true;
      return undefined;
    } catch (err) {
      if (this.input.isGone()) throw err;
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  /** The agent has named its options only after they were to be set. */
  get isDue(): boolean {
    return !this.hadOptions && this.offered().length > 0;
  }

  private async applyOptions(chosen: DriverChoice): Promise<void> {
    this.hadOptions = this.offered().length > 0;
    if (!this.hadOptions) return;
    const refused: OptionValue[] = [];
    for (const { option: { id } } of this.offered()) {
      if (id === MODE_OPTION) continue;
      // The one before can have changed this one.
      const known = this.offered().find(({ option }) => option.id === id);
      if (!known || known.configId === undefined) continue;
      const wanted = id === THINKING_OPTION ? usableChoice(chosen, [known.option]).effort : chosenValue(chosen.options, id);
      const value = wanted !== undefined && takesValue(known.option, wanted) ? wanted : this.valueBefore(known);
      if (value === undefined || value === known.current) continue;
      try {
        await this.set(known.configId, value);
        this.changed.set(id, { before: this.changed.get(id)?.before ?? known.current, now: value });
      } catch (err) {
        if (this.input.isGone()) throw err;
        console.warn(`[goodvibes] ${this.input.name} did not take "${known.option.name}": ${err instanceof Error ? err.message : String(err)}`);
        if (value === wanted) refused.push({ id, value });
      }
    }
    this.refused = [...refused, ...usableChoice(chosen, this.offered().map(({ option }) => option)).refused];
  }

  /** What an option goes back to when the user takes a choice back. Another model has values of its own. */
  private valueBefore({ option, current }: AgentOption): string | boolean | undefined {
    const change = this.changed.get(option.id);
    return change && change.now === current && takesValue(option, change.before) ? change.before : undefined;
  }

  private async applyMode({ options }: DriverChoice): Promise<void> {
    const { input } = this;
    const level = input.isNonOwner && input.level !== 'off' ? 'low' : input.level;
    const wanted = chosenValue(options, MODE_OPTION);
    const mode = this.offered().find(({ option }) => option.id === MODE_OPTION)?.option;
    const choice = mode?.kind === 'choice' ? mode.choices.find(({ id }) => id === wanted) : undefined;
    const picked = choice && !input.isNonOwner && level !== 'off' && countsAt(choice, level) ? choice.id : undefined;
    // The agent may have changed its mode itself since; only another choice of the user's undoes that.
    if (this.modeSetFor && this.modeSetFor.picked === picked) return;
    this.modeSetFor = { picked };
    const change = async (into: string | undefined): Promise<void> => {
      for (const next of acpModeChanges(this.modes, level, input.autoMode, into)) await this.changeMode(next);
    };
    try {
      await change(picked ?? this.ownMode);
    } catch (err) {
      if (picked === undefined || input.isGone() || !(err instanceof AcpRequestError)) throw err;
      this.refused = [...this.refused, { id: MODE_OPTION, value: picked }];
      await change(this.ownMode);
    }
  }

  private async changeMode({ configId, mode }: AcpModeChange): Promise<void> {
    const { mode: main } = this.modes;
    if (configId === undefined) {
      await this.input.request('session/set_mode', { modeId: mode });
      this.setup = { ...this.setup, modes: { ...asRecord(this.setup['modes']), currentModeId: mode } };
    } else {
      await this.set(configId, mode);
    }
    if (configId === main.configId) this.ownMode ??= acpWorkMode(main);
  }

  /** Sets one option. The answer lists all of them as they are with it, unless a report has come meanwhile. */
  private async set(configId: string, value: string | boolean): Promise<void> {
    const { reports } = this;
    const answer = await this.input.request('session/set_config_option', {
      configId,
      value,
      ...(typeof value === 'boolean' ? { type: 'boolean' } : {}),
    });
    if (this.reports !== reports) return;
    const setup = asRecord(answer);
    if (Array.isArray(setup?.['configOptions'])) {
      this.take(setup);
      return;
    }
    this.setup = {
      ...this.setup,
      configOptions: configOptions(this.setup).map((option) => (option['id'] === configId ? { ...option, currentValue: value } : option)),
    };
  }

  private take(reported: Fields): void {
    const known = (key: string): Fields => (reported[key] === undefined || reported[key] === null ? {} : { [key]: reported[key] });
    this.setup = { ...this.setup, ...known('configOptions'), ...known('models'), ...known('modes') };
    const { models, current } = offeredModels(this.setup);
    const options = this.offered().map(({ option }) => option);
    // Some options belong to the model the session is on, and nobody knows them for the others.
    const isSameForAll = !Array.isArray(this.setup['configOptions']);
    this.input.onOffer({
      models: models.map((model) => (isSameForAll || model.id === current ? { ...model, options } : model)),
      ...(this.isUntouched && !this.hasSetModel ? { options } : {}),
    }, current);
  }

  /** The options of the model the session is on. */
  private offered(): readonly AgentOption[] {
    const { setup } = this;
    const listed = configOptions(setup);
    const model = selectOption(setup, 'model');
    const thinking = selectOption(setup, 'thought_level', 'thinking');
    const mode = listed.find((option) => option['category'] === 'mode' && Array.isArray(option['options']));
    const options = listed.flatMap((entry): AgentOption[] => {
      const { id: configId, category, currentValue } = entry;
      if (typeof configId !== 'string' || !configId || configId.length > MAX_NAME_CHARS) return [];
      if (entry === model || category === 'model' || category === 'collaboration_mode') return [];
      if (this.input.autoMode !== undefined && entry !== thinking) return [];
      const id = entry === thinking ? THINKING_OPTION : entry === mode ? MODE_OPTION : OWN_IDS.has(configId) ? `agent:${configId}` : configId;
      const names = { id, ...describe(entry === thinking ? 'Thinking' : entry['name'], configId, entry['description']) };
      if (entry['type'] === 'boolean' || typeof currentValue === 'boolean') {
        const current = typeof currentValue === 'boolean' ? currentValue : undefined;
        return [{ configId, current, option: { ...names, kind: 'switch', ...this.byItself(id, current) } }];
      }
      if (!Array.isArray(entry['options'])) return [];
      const current = typeof currentValue === 'string' ? currentValue : undefined;
      const choices = toChoices(selectChoices(entry), current, entry === mode ? this.levelOfMode : undefined);
      return choices.length > 0 ? [{ configId, current, option: { ...names, kind: 'choice', choices, ...this.byItself(id, current) } }] : [];
    });
    return [...options, ...(mode ? [] : this.sessionModes(options))].slice(0, MAX_OPTIONS);
  }

  /** The modes of an agent that has no option for them. */
  private sessionModes(options: readonly AgentOption[]): readonly AgentOption[] {
    const modes = asRecord(this.setup['modes']);
    const current = typeof modes?.['currentModeId'] === 'string' ? modes['currentModeId'] : undefined;
    const available = (Array.isArray(modes?.['availableModes']) ? modes['availableModes'] : []).flatMap((entry: unknown): Choice[] => {
      const { id, name, description } = asRecord(entry) ?? {};
      return typeof id === 'string' && id
        ? [{ value: id, name: typeof name === 'string' ? name : id, ...(typeof description === 'string' ? { description } : {}) }]
        : [];
    });
    const thinking = options.find(({ option }) => option.id === THINKING_OPTION)?.option;
    const isThinkingAgain = thinking !== undefined && available.every(({ value }) => takesValue(thinking, value));
    if (available.length < 2 || isThinkingAgain || this.input.autoMode !== undefined) return [];
    return [{
      configId: undefined,
      current,
      option: { id: MODE_OPTION, name: 'Mode', kind: 'choice', choices: toChoices(available, current, this.levelOfMode) },
    }];
  }

  private readonly levelOfMode = (mode: string): AutonomyLevel | undefined =>
    acpModeLevel(mode, this.ownMode ?? (this.isUntouched ? this.modes.mode.current : undefined));

  /** What the agent has an option at while nobody has set it. The mode is a matter of the level. */
  private byItself<T extends string | boolean>(id: string, current: T | undefined): { readonly current?: T } {
    return this.isUntouched && id !== MODE_OPTION && !this.changed.has(id) && current !== undefined ? { current } : {};
  }
}
