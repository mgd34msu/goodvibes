/**
 * The programs that can answer a conversation, and the models and commands they report.
 * Without zod, so the web app's first load stays small.
 */
import {
  chosenValue,
  CONTEXT_OPTION,
  findOption,
  takesValue,
  thinkingLevels,
  thinkingOption,
  withValue,
  type ModelOption,
  type OptionValue,
} from './model-options.ts';
import type { ProgramRef } from './program-accounts.ts';

export * from './model-options.ts';
export * from './mcp-server-variables.ts';
export * from './program-sign-ins.ts';
export * from './program-accounts.ts';
export * from './account-fields.ts';
export * from './program-exit-text.ts';
export * from './program-work.ts';

export const DRIVER_IDS = [
  'native',
  'claude-code',
  'codex',
  'opencode',
  'muse',
  'acp',
  'antigravity',
] as const;

export type DriverId = (typeof DRIVER_IDS)[number];

/** What people call each program. */
export const PROGRAM_NAMES: Record<DriverId, string> = {
  native: 'GoodVibes',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  muse: 'Muse',
  acp: 'the ACP agent',
  antigravity: 'Antigravity',
};

/** The thinking levels of GoodVibes' own agent. */
export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'max'] as const;

/** What can be chosen for it: "auto" leaves the level to the model. */
export const REASONING_CHOICES = ['auto', ...REASONING_EFFORTS] as const;
export type ReasoningChoice = (typeof REASONING_CHOICES)[number];

/** A program, and for an ACP agent which one: `claude-code`, `acp:gemini-cli`. */
export function programKey(driverId: DriverId, acpAgentId?: string): string {
  return driverId === 'acp' && acpAgentId ? `acp:${acpAgentId}` : driverId;
}

/** The program `programKey` gave this name; undefined when there is none. */
export function programOfKey(key: string): ProgramRef | undefined {
  const isAgent = key.startsWith('acp:');
  const driverId = DRIVER_IDS.find((id) => id === (isAgent ? 'acp' : key));
  return driverId && (isAgent ? { driverId, acpAgentId: key.slice('acp:'.length) } : { driverId });
}

/** The setting that keeps the model last picked for a program, or for GoodVibes' own agent. */
export function modelSettingKey(driverId: DriverId, acpAgentId?: string): string {
  return driverId === 'native' ? 'model.default' : `drivers.${programKey(driverId, acpAgentId)}.model`;
}

/** The setting that keeps the thinking level last picked for a program, or for GoodVibes' own agent. */
export function effortSettingKey(driverId: DriverId, acpAgentId?: string): string {
  return driverId === 'native' ? 'model.reasoningEffort' : `drivers.${programKey(driverId, acpAgentId)}.reasoningEffort`;
}

/** The setting that keeps what was last set for the models of a program. */
export function optionsSettingKey(driverId: DriverId, acpAgentId?: string): string {
  return `drivers.${programKey(driverId, acpAgentId)}.options`;
}

/** Whether a setting keeps the model or the thinking level last picked for an outside program. */
export function isProgramChoiceKey(key: string): boolean {
  const program = /^drivers\.([a-z0-9][a-z0-9:._-]{0,79})\.(?:reasoningEffort|model)$/.exec(key)?.[1];
  const driverId = program === undefined ? undefined : programOfKey(program)?.driverId;
  return driverId !== undefined && driverId !== 'native';
}

export interface ProgramSwitch {
  /** The setting that keeps it. */
  readonly key: string;
  readonly label: string;
  readonly description: string;
  /** What the page says beside the switch while it is off. */
  readonly whenOff?: string | undefined;
  readonly isOnByDefault: boolean;
}

export const CONTINUE_AFTER_RESTART: ProgramSwitch = {
  key: 'drivers.continueAfterRestart',
  label: 'Go on after a restart',
  description: 'A reply that an update, a crash or a restart cut off goes on by itself: one of GoodVibes\' own agent, Claude Code, Codex or another program, also when a chat or another of your machines waits for it.',
  isOnByDefault: true,
};

/** The setting that holds the replies a restart cut off, until each has gone on or is known not to. */
export const CUT_OFF_REPLIES = 'replies.cutOff';

export const SUGGEST_NEXT_MESSAGE: ProgramSwitch = {
  key: 'drivers.suggestNextMessage',
  label: 'Suggest the next message',
  description: 'After a reply, the empty message box shows what you may want to say next, and Tab takes it over. Claude Code does this with one more request on your plan each time; an ACP agent does it if it can.',
  isOnByDefault: false,
};

export const LOOK_FOR_UPDATES: ProgramSwitch = {
  key: 'drivers.lookForUpdates',
  label: 'Look for new versions',
  description: 'This page shows when Claude Code or Antigravity has a newer version. GoodVibes asks their model providers, or the package manager you installed them with, at most once an hour.',
  isOnByDefault: true,
};

/** What the settings let the user turn on and off for the outside programs. */
export const PROGRAM_SWITCHES: readonly ProgramSwitch[] = [CONTINUE_AFTER_RESTART, SUGGEST_NEXT_MESSAGE, LOOK_FOR_UPDATES];

export const KEEP_AT_PROVIDER: ProgramSwitch = {
  key: 'promptCache.warming.enabled',
  label: 'Keep chats ready at the provider while you pause',
  description: 'Anthropic, OpenAI and Google forget a chat after some minutes, and then your next message makes them read all of it again at the full price. So GoodVibes\' own agent sends them a short request now and then, which also counts as usage. It stops as soon as that would cost more than it saves.',
  isOnByDefault: true,
};

/** What the settings let the user turn on and off for GoodVibes' own agent. */
export const OWN_AGENT_SWITCHES: readonly ProgramSwitch[] = [KEEP_AT_PROVIDER];

/** How much of a conversation a program gets that did not hold it itself. */
export const HISTORY_AS_TEXT = {
  key: 'drivers.historyTokens',
  label: 'Conversation handed to another program',
  description: 'When a conversation goes on with a program that did not hold it, its newest messages go along as text, up to this many tokens.',
  initial: 16_000,
  least: 1_024,
  most: 64_000,
} as const;
const ASSUMED_WINDOW = 128_000;
const LEAST_RESERVE = 16_000;

export function isHistoryTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= HISTORY_AS_TEXT.least && value <= HISTORY_AS_TEXT.most;
}

/** The tokens of `HISTORY_AS_TEXT` that fit a model beside the work it still has to do. */
export function historyBudget(stored: unknown, contextWindow = ASSUMED_WINDOW): number {
  const reserve = Math.max(LEAST_RESERVE, Math.ceil(contextWindow / 4));
  return Math.max(0, Math.min(isHistoryTokens(stored) ? stored : HISTORY_AS_TEXT.initial, contextWindow - reserve));
}

/** An installation or update of a program, and how it ended. */
export interface ProgramSetupJob {
  readonly kind: 'install' | 'update';
  readonly status: 'running' | 'done' | 'failed' | 'cancelled';
  readonly message: string;
  /** It can be stopped without leaving half a program behind. */
  readonly canCancel: boolean;
  /** For how long it runs, while it does. */
  readonly runningMs?: number | undefined;
  /** What the installer that runs has received over the network, on a system that tells. */
  readonly receivedBytes?: number | undefined;
}

/** What `drivers.setup` answers for a program that GoodVibes can install or update. */
export interface ProgramSetup {
  readonly driverId: DriverId;
  readonly name: string;
  readonly installed: boolean;
  readonly version?: string | undefined;
  readonly newestVersion?: string | undefined;
  /** The newest version is still being asked for. Whoever asks again gets it once it is known. */
  readonly isLooking?: boolean | undefined;
  readonly isBehind: boolean;
  /** Something is installed, but conversations cannot use it, and why. */
  readonly problem?: string | undefined;
  /** The model provider's own installer, as GoodVibes runs it. Missing when the program is there and works. */
  readonly installCommand?: string | undefined;
  /** How this copy is updated. `runsHere` is false when that is for the user to do in a terminal. */
  readonly update?: { readonly command: string; readonly runsHere: boolean } | undefined;
  /** The copy in use is one GoodVibes keeps, and can remove. */
  readonly isOwnCopy: boolean;
  readonly job?: ProgramSetupJob | undefined;
}

/** One line on the version of a program, for a settings page or a screen of the terminal. */
export function programVersionLine(setup: ProgramSetup): string {
  if (!setup.installed) return 'Not installed';
  const version = setup.version ? `Version ${setup.version}` : 'Installed';
  const copy = setup.isOwnCopy ? ', a copy kept by GoodVibes' : '';
  if (setup.isBehind) return `${version}${copy}. ${setup.newestVersion} is out.`;
  if (setup.isLooking) return `${version}${copy}. Looking for a newer one.`;
  return setup.newestVersion ? `${version}${copy}, the newest` : `${version}${copy}`;
}

/** What GoodVibes can do about a program now. */
export function programSetupAction(setup: ProgramSetup): 'install' | 'update' | undefined {
  if (setup.job?.status === 'running') return undefined;
  if (setup.isBehind && (setup.isOwnCopy || setup.update?.runsHere)) return 'update';
  return setup.installCommand ? 'install' : undefined;
}

/** The command that updates a program when GoodVibes leaves that to the user. */
export function updateForTerminal(setup: ProgramSetup): string | undefined {
  return setup.isBehind && setup.update && !setup.update.runsHere ? setup.update.command : undefined;
}

export function isSwitchOn({ isOnByDefault }: ProgramSwitch, stored: unknown): boolean {
  return typeof stored === 'boolean' ? stored : isOnByDefault;
}

/** An ACP conversation names its agent in front of the model: `acp:gemini-cli/gemini-3-pro`. */
export function acpSelection(model: string | undefined): {
  readonly acpAgentId?: string | undefined;
  readonly model?: string | undefined;
} {
  const trimmed = model?.trim();
  const named = trimmed ? /^acp[:/]([^:/\s]+)(?:[:/](.+))?$/i.exec(trimmed) : null;
  if (!named) return { model };
  return { acpAgentId: named[1], model: named[2]?.trim() || undefined };
}

export function acpModel(acpAgentId: string, model: string | undefined): string {
  return model ? `acp:${acpAgentId}/${model}` : `acp:${acpAgentId}`;
}

/** A model as the program lists it. */
export interface ProgramModel {
  /** The program's own id, sent back to it unchanged. */
  readonly id: string;
  readonly displayName: string;
  /** The name its replies carry, when that is another one. */
  readonly answersAs?: string | undefined;
  /** Whose model it is, for a program that offers models of several providers. */
  readonly providerId?: string | undefined;
  readonly providerName?: string | undefined;
  /** How many tokens it takes, where the program says so. */
  readonly contextWindow?: number | undefined;
  /** What can be set for it; missing while the program has not told, because no conversation used the model yet. */
  readonly options?: readonly ModelOption[] | undefined;
}

/** What `drivers.models` answers: the models the program has for its signed-in account. */
export interface ProgramModels {
  readonly driverId: DriverId;
  readonly models: readonly ProgramModel[];
  /** What can be set in a conversation that leaves the model to the program. */
  readonly options?: readonly ModelOption[] | undefined;
  /** When the program gave this list. */
  readonly checkedAt?: number | undefined;
  /** The program should be asked again. */
  readonly stale: boolean;
  /** The thinking level kept for this program, or else GoodVibes' own. */
  readonly effort?: string | undefined;
  /** Why the program gave no list the last time it was asked. */
  readonly problem?: {
    readonly reason: 'not-installed' | 'not-signed-in' | 'no-answer';
    readonly message: string;
    /** It is not signed in, and GoodVibes can start its sign-in. */
    readonly canSignIn?: boolean | undefined;
  } | undefined;
}

/** What Claude Code adds to a model's name for its larger context window. */
export const LARGE_CONTEXT = /\[1m\]$/i;

/** The model of a program's list that wrote a reply, by the name the reply has for it. */
export function findAnsweringModel(models: readonly ProgramModel[], writer: string | undefined): ProgramModel | undefined {
  if (!writer) return undefined;
  const plain = (name: string): string => name.toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
  return findProgramModel(models, writer)
    ?? models.find((m) => m.answersAs === writer)
    ?? models.find((m) => plain(m.answersAs ?? m.id) === plain(writer));
}

/**
 * The model of a program's list that a conversation's model names. Models picked before the lists
 * came from the programs carry the model provider in front.
 */
export function findProgramModel(models: readonly ProgramModel[], model: string | undefined): ProgramModel | undefined {
  const asked = acpSelection(model).model;
  if (!asked) return undefined;
  const bare = asked.replace(/^(?:anthropic|openai-codex|openai|meta|antigravity|google|gemini)[:/]/i, '');
  return models.find((m) => m.id === asked)
    ?? models.find((m) => m.id === bare)
    ?? models.find((m) => m.id === bare.replace(LARGE_CONTEXT, ''));
}

/**
 * What a conversation has set for its model, of what can be set for it. A model picked before the context
 * window was an option of its own still has the window in its name.
 */
export function valuesOf(
  session: { readonly model?: string | undefined; readonly options?: readonly OptionValue[] | undefined },
  options: readonly ModelOption[] | undefined,
): readonly OptionValue[] {
  const values = session.options ?? [];
  const contextWindow = findOption(options, CONTEXT_OPTION);
  return contextWindow && takesValue(contextWindow, '1m')
    && LARGE_CONTEXT.test(session.model ?? '') && chosenValue(values, CONTEXT_OPTION) === undefined
    ? withValue(values, CONTEXT_OPTION, '1m')
    : values;
}

/**
 * What can be set for a conversation's model: undefined when that is not known, because the program
 * lists no such model or has not told yet. A program that does not say what its own default model has
 * gets the thinking levels of all its models, or GoodVibes' own.
 */
export function optionsOf(list: Pick<ProgramModels, 'models' | 'options'> | undefined, model: string | undefined): readonly ModelOption[] | undefined {
  if (!list || acpSelection(model).model) return findProgramModel(list?.models ?? [], model)?.options;
  if (list.options) return list.options;
  // The longest list first, so that the levels stay in the program's order.
  const levels = list.models.map(({ options }) => thinkingLevels(options)?.choices.map(({ id }) => id) ?? [])
    .sort((a, b) => b.length - a.length)
    .flat();
  return thinkingOption(levels.length > 0 ? levels : REASONING_EFFORTS);
}

/** An option by its id, as the model has it or else another one of the same program. */
export function namedOption(list: Pick<ProgramModels, 'models' | 'options'>, model: string | undefined, id: string): ModelOption | undefined {
  return [optionsOf(list, model), list.options, ...list.models.map(({ options }) => options)]
    .flatMap((options) => findOption(options, id) ?? [])[0];
}

/** What `session.commands` answers. Without `program` GoodVibes' own agent answers the session. */
export interface ProgramCommands {
  readonly program?: string | undefined;
  readonly commands: ReadonlyArray<{
    readonly name: string;
    readonly description?: string | undefined;
    /** What to type after the name. */
    readonly argumentHint?: string | undefined;
  }>;
}

/** One line on a program's command for a menu: what to type after its name, and what it does. */
export function programCommandSummary(program: string | undefined, command: ProgramCommands['commands'][number]): string {
  const summary = command.description?.trim() || `${program ?? 'Program'} command`;
  const hint = command.argumentHint?.trim();
  return hint ? `${hint} · ${summary}` : summary;
}
