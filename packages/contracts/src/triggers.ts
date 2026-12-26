/** What every screen shows of the triggers: what they wait for and do, what runs for them right now, and what became of it. */
import { joinCommandLine } from './command-line.ts';

/** What a trigger that is made in an app can wait for. */
export const TRIGGER_EVENTS: Readonly<Record<string, string>> = {
  'turn.completed': 'When an answer is finished',
  'turn.failed': 'When an answer fails',
  'approval.requested': 'When GoodVibes needs a decision from you',
  'checkpoint.created': 'When a checkpoint is made',
};

const WAITS_FOR: Readonly<Record<string, string>> = { ...TRIGGER_EVENTS, 'watcher.changed': 'When something changes that is watched' };
export const triggerEventText = (eventType: string): string => WAITS_FOR[eventType] ?? eventType;

const HAS_HAPPENED: Readonly<Record<string, string>> = {
  'turn.completed': 'An answer was finished',
  'turn.failed': 'An answer failed',
  'approval.requested': 'GoodVibes needed a decision from you',
  'checkpoint.created': 'A checkpoint was made',
  'watcher.changed': 'Something changed that is watched',
};

/** A command that triggers may run, as `triggers.grants.list` gives it. */
export interface TriggerCommand {
  readonly id: string;
  readonly description: string;
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly digest: string;
}

/** A trigger as `triggers.list` gives it. */
export interface ListedTrigger {
  readonly id: string;
  readonly name: string;
  readonly projectId?: string | undefined;
  readonly eventType: string;
  readonly actionPrompt: string;
  readonly grantId?: string | undefined;
  readonly grantDigest?: string | undefined;
  /** Its commands that run right now. */
  readonly running?: ReadonlyArray<{ readonly id: string; readonly startedAt: number }> | undefined;
  /** How many of its commands and chats wait for a free place. */
  readonly waiting?: number | undefined;
}

export const triggerCommandLine = ({ command, args = [] }: Pick<TriggerCommand, 'command' | 'args'>): string => joinCommandLine([command, ...args]);

/** The command a trigger runs. None when it sends a prompt, or when its command was changed or taken back since. */
export function commandOfTrigger({ grantId, grantDigest }: ListedTrigger, commands: readonly TriggerCommand[]): TriggerCommand | undefined {
  return commands.find(({ id, digest }) => id === grantId && digest === grantDigest);
}

/** What a trigger does. Without `commands` they are not known. */
export function triggerText(trigger: ListedTrigger, commands: readonly TriggerCommand[] | undefined): string {
  const { grantId, actionPrompt } = trigger;
  if (!grantId) return actionPrompt;
  if (!commands) return `Runs the command ${grantId}`;
  const command = commandOfTrigger(trigger, commands);
  if (command) return `Runs ${triggerCommandLine(command)}`;
  return `Runs nothing: the command ${grantId} was ${commands.some(({ id }) => id === grantId) ? 'changed' : 'taken back'}.`;
}

/** Something a trigger did, as `triggers.firings` gives it. */
export interface TriggerFiring {
  readonly id: string;
  readonly firedAt: number;
  readonly eventType: string;
  /** What the event was about, such as the chat it came from. Versions up to 4.4.0 did not note it. */
  readonly about?: string | undefined;
  /** What the trigger looked at. */
  readonly observationSample: string;
  /** The command it was to run, else a chat. */
  readonly grantId?: string | undefined;
  readonly status: string;
  /** Why it failed or was not run, or how its command ended. */
  readonly detail?: string | undefined;
}

const FIRING_TEXTS: Readonly<Record<string, string>> = {
  waiting: 'waiting',
  pending: 'running',
  fired: 'began a chat',
  grant_executed: 'ran',
  grant_failed: 'failed',
  grant_refused: 'refused',
  stopped: 'stopped',
  not_run: 'not run',
  storm_capped: 'left out',
};

export const triggerFiringText = (status: string): string => FIRING_TEXTS[status] ?? status;
export const isFailedFiring = ({ status }: Pick<TriggerFiring, 'status'>): boolean => status === 'grant_failed' || status === 'grant_refused';

/** Why a trigger did something, with which command, and how that ended. */
export function triggerFiringNote({ eventType, about, observationSample, grantId, detail }: TriggerFiring): string {
  const happened = HAS_HAPPENED[eventType];
  // The whole event is written for programs.
  const found = about ?? (happened !== undefined && observationSample.startsWith('{') ? '' : observationSample);
  return [
    [happened ?? eventType, found].filter(Boolean).join(': '),
    grantId && `Command: ${grantId}`,
    detail,
  ].filter(Boolean).join('\n');
}
