import type { ApprovalRecord } from './core-records.ts';
import { firstChars } from './text-truncation.ts';

/** A command, a request or a question of a hook, for as long as it takes. */
export interface HookRun {
  readonly name: string;
  readonly stage: string;
  /** The tool, or what else the hook was called for. */
  readonly target: string;
  readonly sessionId?: string | undefined;
  /** Nothing waits for its end. */
  readonly isBackground?: boolean | undefined;
  /** Ends it. What waits for its answer gets the one of a hook that failed. */
  readonly stop: () => void;
}

/** Told when a hook begins. What it gives back is called when the hook has ended, by itself or because it was stopped. */
export type HookRunWatcher = (run: HookRun) => (wasStopped?: boolean) => void;

/** A hook that runs right now, as the screens show it. */
export interface RunningHook extends Omit<HookRun, 'stop'> {
  readonly id: string;
  readonly startedAt: number;
}

/** The hooks of a plugin that can't run on this computer. */
export interface HooksThatCannotRun {
  /** Of the plugin or hook pack. */
  readonly name: string;
  readonly why: string;
}

/** What `hooks.running` answers. A service up to 4.4.0 tells only those that run. */
export interface RunningHooksAnswer {
  readonly hooks: readonly RunningHook[];
  readonly cannotRun?: readonly HooksThatCannotRun[] | undefined;
}

/** The event that brings the hooks that run when they have changed. */
export const HOOKS_RUNNING = 'hooks.running';

/** A longer input is not in a variable, which the system would refuse with some more. It is always whole on stdin. */
export const MAX_HOOK_VARIABLE_BYTES = 32 * 1024;
/** What a hook may answer. One without an end is not kept in memory. */
export const MAX_HOOK_ANSWER_BYTES = 16 * 1024 * 1024;
export const HOOK_ANSWER_TOO_LONG = `The hook wrote more than ${MAX_HOOK_ANSWER_BYTES / 1024 / 1024} MB`;
const MAX_HOOK_CONTEXT_CHARS = 64 * 1024;

/** What a hook tells the model, or its beginning with how much more there was. */
export function hookContext(text: string): string {
  const left = text.length - MAX_HOOK_CONTEXT_CHARS;
  return left > 0 ? `${firstChars(text, MAX_HOOK_CONTEXT_CHARS)}\n[The hook wrote ${left} characters more. They are left out here.]` : text;
}

/** An error of a hook that was stopped by hand. */
export class HookStoppedError extends Error {
  constructor() {
    super('The hook was stopped');
  }
}

/** When a hook that runs too long is ended, as a person reads it. */
export function hookEndText(timeout: number | undefined): string {
  return timeout === undefined ? 'runs to its end' : `is ended after ${timeout} s`;
}

/** A hook as `hooks.list` gives it. */
export interface ListedHook {
  readonly id: string;
  readonly name: string;
  readonly stage: string;
  readonly toolPattern: string;
  readonly action: string;
  readonly message: string;
  readonly runner?: string | undefined;
  readonly command?: string | undefined;
  /** Without the parts that may be secret. */
  readonly url?: string | undefined;
  readonly timeout?: number | undefined;
}

/** False for one that only compares names, which ends at once. */
export function takesTime({ runner = 'pattern' }: Pick<ListedHook, 'runner'>): boolean {
  return runner !== 'pattern';
}

export const HOOK_TIMEOUT_HELP = 'Seconds after which it is ended, such as 30. Empty: it runs to its end.';

/** The seconds a person has typed for the end of a hook; `null` when it is to run to its end, `undefined` when it is no such number. */
export function hookTimeoutOf(typed: string): number | null | undefined {
  const text = typed.trim();
  if (text === '') return null;
  const seconds = Number(text.replace(',', '.'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

/** A new hook as it is filled in, in both apps. */
export interface HookDraft {
  readonly name: string;
  readonly stage: keyof typeof HOOK_STAGES;
  readonly toolPattern: string;
  readonly action: keyof typeof HOOK_ACTIONS;
  readonly runner: keyof typeof HOOK_RUNNERS;
  readonly command: string;
  readonly url: string;
  readonly message: string;
  readonly timeout: string;
}

/** What can be chosen for a new hook, and how a person reads it. */
export const HOOK_STAGES = {
  'pre-tool': 'Before a tool', 'post-tool': 'After a tool', 'pre-turn': 'Before a reply', 'post-turn': 'After a reply',
} as const;
const HOOK_ACTIONS = { warn: 'Warns', deny: 'Refuses', allow: 'Skips the hooks after it', ask: 'Asks you' } as const;
export const HOOK_RUNNERS = { pattern: 'Always', command: 'As a command says', http: 'As a web address says' } as const;

export const HOOK_HELP = 'It runs by itself before or after a tool or a reply. Beforehand it can warn, refuse, ask you, or skip the hooks after it. '
  + 'Afterwards there is nothing left to refuse. No hook spares you an approval card: your autonomy level decides on those.';

/** How the command or the address of a hook says no. */
export const HOOK_NO_HELP = {
  command: 'It says no when it ends with another code than 0.',
  http: 'It says no with {"allow":false} in its answer.',
} as const;

/** False for a hook that comes when there is nothing left to refuse. */
export const isBeforehand = (stage: string): boolean => stage.startsWith('pre-');

export const isAboutTools = (stage: string): boolean => stage.endsWith('-tool');

/** You can be asked before a tool and before a reply. Before a chat begins or is shortened, a hook that asks refuses. */
const hasCard = (stage: string): boolean => stage === 'pre-tool' || stage === 'pre-turn';

/** A command or an address decides, and the action is what the hook does when that says no. */
export const isToldNo = (runner: string | undefined): boolean => runner === 'command' || runner === 'http';

/** The actions that do something at this time, as a person reads them. */
export function hookActionsFor({ stage, runner }: Pick<HookDraft, 'stage' | 'runner'>): Partial<Record<HookDraft['action'], string>> {
  const { warn, deny, ask } = HOOK_ACTIONS;
  const allow = isToldNo(runner) ? 'Only notes it' : HOOK_ACTIONS.allow;
  return isBeforehand(stage) ? { warn, deny, ask, allow } : { warn, allow };
}

/** What is chosen, or the first choice when that one does nothing at this time. */
export const hookActionOf = (draft: Pick<HookDraft, 'stage' | 'runner' | 'action'>): HookDraft['action'] => (hookActionsFor(draft)[draft.action] ? draft.action : 'warn');

/** `*` in the pattern stands for any text. It takes no longer than the two are long. */
function matchesGlob(pattern: string, target: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === target;
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < target.length) {
    if (pi < pattern.length && pattern[pi] === target[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}

/** Whether a hook is for this tool or event: by its name, by `effect:<risk class>`, or by a path such as `pre:tool:exec`. */
export function matchesHookPattern(
  pattern: string,
  target: string,
  meta?: { readonly effectClass?: string | undefined; readonly eventPath?: string | undefined },
): boolean {
  const p = pattern.trim();
  if (p.toLowerCase().startsWith('effect:')) {
    const want = p.slice('effect:'.length).trim().toLowerCase();
    return Boolean(meta?.effectClass && matchesGlob(want, meta.effectClass.toLowerCase()));
  }
  if (p.includes(':') && meta?.eventPath && matchesGlob(p.toLowerCase(), meta.eventPath.toLowerCase())) return true;
  return matchesGlob(p, target);
}

/** What a hook before or after a reply is called for. */
const OF_REPLIES: Readonly<Record<string, readonly (readonly [target: string, eventPath: string])[]>> = {
  'pre-turn': [['turn', 'pre:turn:start'], ['turn', 'pre:turn:steer']],
  'post-turn': ['completed', 'failed', 'cancelled'].map((status) => [status, `post:turn:${status}`] as const),
};

/** It is for a tool, and comes when there is none. */
const isNeverCalled = (stage: string, pattern: string): boolean =>
  OF_REPLIES[stage]?.some(([target, eventPath]) => matchesHookPattern(pattern, target, { eventPath })) === false;

const WHEN: Readonly<Record<string, string>> = {
  ...HOOK_STAGES,
  'pre-session': 'Before a chat begins', 'post-session': 'After a chat has ended',
  'pre-compact': 'Before a chat is shortened', 'post-compact': 'After a chat was shortened', 'on-error': 'After an error',
};

/** When a hook runs, such as `Before a tool`. */
export const hookStageText = (stage: string): string => WHEN[stage] ?? stage;

const HOW: Readonly<Record<string, string>> = { command: 'as a command says', http: 'as a web address says', prompt: 'as the decision model says' };

/** What a hook does and when, such as `Refuses · before a tool: exec`, and for one whose choice does nothing at its time that it doesn't. */
export function hookText({ stage, toolPattern, action, runner = 'pattern' }: ListedHook): string {
  const isLate = !isBeforehand(stage);
  const does: Readonly<Record<string, string>> = {
    ...HOOK_ACTIONS,
    ...(isToldNo(runner) ? { allow: 'Only notes it' } : {}),
    ...(isLate ? { deny: 'Can no longer refuse anything', ask: 'Can no longer ask anything' } : hasCard(stage) ? {} : { ask: 'Refuses, as you can\'t be asked then' }),
  };
  const forWhich = isAboutTools(stage) ? `: ${toolPattern === '*' ? 'all of them' : toolPattern}`
    : toolPattern === '*' ? ''
      : isNeverCalled(stage, toolPattern) ? `, but never runs, as it is only for tools: ${toolPattern}` : `, only for ${toolPattern}`;
  return [
    does[action] ?? action,
    `${hookStageText(stage).toLowerCase()}${forWhich}`,
    ...(runner === 'pattern' ? [] : [HOW[runner] ?? runner]),
  ].join(' · ');
}

/** Which hook asks before a reply, and what, in one line, for where the card itself isn't shown. Undefined for a card about anything else. */
export const askedBeforeReply = ({ toolName, askedBy = 'A hook', reason }: Pick<ApprovalRecord, 'toolName' | 'askedBy' | 'reason'>): string | undefined =>
  (toolName === 'message' ? `${askedBy} asks before a reply${reason ? `: ${reason.replace(/[^.!?]$/, '$&.')}` : '.'}` : undefined);

/** What a card asks, where nothing else of it is shown. */
export const askedInShort = (card: Pick<ApprovalRecord, 'toolName' | 'askedBy' | 'reason' | 'summary'>): string =>
  [askedBeforeReply(card), card.summary].filter(Boolean).join(' ');

/** Whether something is refused only as long as this hook is there. */
export const refusesSomething = ({ stage, toolPattern, action }: ListedHook): boolean =>
  action === 'deny' && isBeforehand(stage) && !isNeverCalled(stage, toolPattern);

/** One run of a hook, as `hooks.traces` lists it. */
export interface PastHookRun {
  readonly id: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly stage: string;
  readonly target: string;
  readonly decision: string;
  readonly durationMs: number;
  readonly detail?: string | undefined;
  readonly createdAt: number;
}

const DID: Readonly<Record<string, string>> = {
  allow: 'had no objection', deny: 'refused it', ask: 'asked for your approval', warn: 'warned', noted: 'said no, which is only noted here',
  skip: 'did not run', background: 'went on in the background',
};

const TOO_LATE = 'changed nothing, as it was over by then';

/** What a hook did in a run, such as `Before a tool: exec · refused it · 12 ms`. */
export function pastHookRunText({ stage, target, decision, durationMs }: PastHookRun): string {
  const isLate = !isBeforehand(stage) && (decision === 'deny' || decision === 'ask');
  const took = durationMs < 1_000 ? `${durationMs} ms` : `${(durationMs / 1_000).toFixed(1)} s`;
  return [
    `${hookStageText(stage)}${isAboutTools(stage) ? `: ${target}` : ''}`,
    isLate ? TOO_LATE : decision === 'ask' && !hasCard(stage) ? 'refused it, as you can\'t be asked then' : DID[decision] ?? decision,
    ...(durationMs > 0 ? [took] : []),
  ].join(' · ');
}

export const EMPTY_HOOK: HookDraft = {
  name: '', stage: 'pre-tool', toolPattern: '*', action: 'warn', runner: 'pattern', command: '', url: '', message: '', timeout: '',
};

/** What `hooks.register` is called with, or what is still missing or wrong. */
export function newHookOf(draft: HookDraft): { readonly problem: string; readonly input?: undefined } | { readonly input: Record<string, unknown>; readonly problem?: undefined } {
  const { runner, stage } = draft;
  const [name, tools, message, command, url] = [draft.name, draft.toolPattern, draft.message, draft.command, draft.url].map((text) => text.trim());
  const action = hookActionOf(draft);
  const toolPattern = isAboutTools(stage) ? tools : '*';
  const timeout = takesTime(draft) ? hookTimeoutOf(draft.timeout) : null;
  if (!name) return { problem: 'It needs a name.' };
  if (!toolPattern) return { problem: 'Write for which tools it is, such as * or exec.' };
  if (runner === 'command' && !command) return { problem: 'Write the command it runs.' };
  if (runner === 'http' && !url) return { problem: 'Write the address it calls.' };
  if (!message) return { problem: 'It needs a message.' };
  if (timeout === undefined) return { problem: HOOK_TIMEOUT_HELP };
  return {
    input: {
      name, stage, toolPattern, action, message, runner,
      ...(runner === 'command' ? { command } : {}),
      ...(runner === 'http' ? { url } : {}),
      ...(timeout === null ? {} : { timeout }),
    },
  };
}

/** A hook that runs and for how long already, as a person reads it. */
export function runningHookText({ stage, target, isBackground, startedAt }: RunningHook, now: number): string {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return `${hookStageText(stage)} · ${target} · for ${seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`}${isBackground ? ' · in the background' : ''}`;
}
