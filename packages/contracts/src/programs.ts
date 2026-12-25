/**
 * The programs that can answer a conversation, and the models and commands they report.
 * Without zod, so the web app's first load stays small.
 */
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

/** A program, and for an ACP agent which one: `claude-code`, `acp:gemini-cli`. */
export function programKey(driverId: DriverId, acpAgentId?: string): string {
  return driverId === 'acp' && acpAgentId ? `acp:${acpAgentId}` : driverId;
}

/** The setting that keeps the model last picked for a program, or for GoodVibes' own agent. */
export function modelSettingKey(driverId: DriverId, acpAgentId?: string): string {
  return driverId === 'native' ? 'model.default' : `drivers.${programKey(driverId, acpAgentId)}.model`;
}

/** The setting that keeps the thinking level last picked for a program, or for GoodVibes' own agent. */
export function effortSettingKey(driverId: DriverId, acpAgentId?: string): string {
  return driverId === 'native' ? 'model.reasoningEffort' : `drivers.${programKey(driverId, acpAgentId)}.reasoningEffort`;
}

/** Whether a setting keeps the model or the thinking level of an outside program. */
export function isProgramChoiceKey(key: string): boolean {
  const program = /^drivers\.([a-z0-9][a-z0-9:._-]{0,79})\.(?:model|reasoningEffort)$/.exec(key)?.[1];
  if (program === undefined) return false;
  const driverId = program.startsWith('acp:') ? 'acp' : program;
  return driverId !== 'native' && DRIVER_IDS.some((id) => id === driverId);
}

export interface ProgramSwitch {
  /** The setting that keeps it. */
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly isOnByDefault: boolean;
}

export const CONTINUE_AFTER_RESTART: ProgramSwitch = {
  key: 'drivers.continueAfterRestart',
  label: 'Go on after a restart',
  description: 'A reply of Claude Code, Codex or another program that an update, a crash or a restart cut off goes on by itself.',
  isOnByDefault: true,
};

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

const MAX_NAMED_WORK = 3;

/** The first names of a program's background work and how many more there are; empty when it gave none. */
export function nameProgramWork(work: readonly string[]): string {
  const more = work.length - MAX_NAMED_WORK;
  return work.slice(0, MAX_NAMED_WORK).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

/** An installation or update of a program, and how it ended. */
export interface ProgramSetupJob {
  readonly kind: 'install' | 'update';
  readonly status: 'running' | 'done' | 'failed' | 'cancelled';
  readonly message: string;
  /** It can be stopped without leaving half a program behind. */
  readonly canCancel: boolean;
}

/** What `drivers.setup` answers for a program that GoodVibes can install or update. */
export interface ProgramSetup {
  readonly driverId: DriverId;
  readonly name: string;
  readonly installed: boolean;
  readonly version?: string | undefined;
  readonly newestVersion?: string | undefined;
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
  readonly effortLevels?: readonly string[] | undefined;
  readonly defaultEffort?: string | undefined;
  /** The highest level the program's settings allow; the ones above it run at this one. */
  readonly effortCap?: string | undefined;
}

/** A thinking level's name in a picker. */
export function effortLevelLabel(model: Pick<ProgramModel, 'effortLevels' | 'effortCap'> | undefined, level: string): string {
  const cap = model?.effortCap;
  const levels = model?.effortLevels ?? [];
  return cap && levels.includes(cap) && levels.indexOf(level) > levels.indexOf(cap) ? `${level} (capped to ${cap})` : level;
}

/**
 * The chosen thinking level by the name a program's model has for it, `offered` being what that model
 * takes. A model without the level keeps its own default. Unknown levels leave the choice as it is.
 */
export function offeredEffort(
  wanted: string | undefined,
  offered: readonly string[] | undefined,
): string | undefined {
  if (!wanted) return undefined;
  if (offered?.includes(wanted)) return wanted;
  if (wanted === 'none') return undefined;
  if (!offered) return wanted;
  return wanted === 'max' ? ['xhigh', 'high'].find((level) => offered.includes(level)) : undefined;
}

/** What `drivers.models` answers: the models the program has for its signed-in account. */
export interface ProgramModels {
  readonly driverId: DriverId;
  readonly models: readonly ProgramModel[];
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
  return models.find((m) => m.id === asked) ?? models.find((m) => m.id === bare);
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
