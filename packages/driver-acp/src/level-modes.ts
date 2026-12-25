/**
 * What a level means for an ACP agent. The protocol knows no levels. At Off the agent is put into its
 * own plan mode, if it has one, and told to plan; at the others the level answers some of its
 * permission requests, and the rest go to the user.
 */
import type { AutonomyLevel } from '@goodvibes/contracts';
import { asRecord, type AcpPermissionOption, type AcpPermissionResponseResult } from './protocol.ts';

/** One mode setting of a session. Without a `configId` it is changed by `session/set_mode`. */
interface AcpModeSetting {
  readonly configId: string | undefined;
  readonly listed: readonly string[];
  readonly current: string | undefined;
}

/** What a session says about its modes: its mode, and whether it plans or builds where that stands apart. */
export interface AcpSessionModes {
  readonly mode: AcpModeSetting;
  readonly collaboration: AcpModeSetting | undefined;
}

export interface AcpModeChange {
  readonly configId: string | undefined;
  readonly mode: string;
}

/** What agents call the mode in which they only plan. Some ids are addresses with the name behind a `#`. */
const PLANS = /(?:^|#)(?:plan|architect)$/;

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function acpSessionModes(setup: Record<string, unknown> | null): AcpSessionModes {
  const options = (Array.isArray(setup?.['configOptions']) ? setup['configOptions'] : []).map((o) => asRecord(o));
  const setting = (category: string): AcpModeSetting | undefined => {
    const select = options.find((o) => o?.['category'] === category && Array.isArray(o['options']));
    const configId = text(select?.['id']);
    if (!select || configId === undefined) return undefined;
    const listed = (Array.isArray(select['options']) ? select['options'] : []).flatMap((entry) => {
      const group = asRecord(entry)?.['options'];
      return (Array.isArray(group) ? group : [entry]).flatMap((e) => text(asRecord(e)?.['value']) ?? []);
    });
    return { configId, listed, current: text(select['currentValue']) };
  };
  const modes = asRecord(setup?.['modes']);
  const available = Array.isArray(modes?.['availableModes']) ? modes['availableModes'] : [];
  return {
    mode: setting('mode') ?? {
      configId: undefined,
      listed: available.flatMap((m) => text(asRecord(m)?.['id']) ?? []),
      current: text(modes?.['currentModeId']),
    },
    collaboration: setting('collaboration_mode'),
  };
}

/** The mode an agent works in when it does not only plan. */
export function acpWorkMode({ listed, current }: AcpModeSetting): string | undefined {
  return current !== undefined && PLANS.test(current)
    ? listed.find((id) => id === 'default') ?? listed.find((id) => !PLANS.test(id))
    : current;
}

/**
 * What has to be set for the level: the agent's plan mode at Off, and out of it at any other level.
 * `autoMode` is the mode in which an agent reviews its own requests: it is in that one at High, where
 * it has it, and in `default` otherwise. `picked` is the mode to be in besides that, where there is one.
 */
export function acpModeChanges(
  modes: AcpSessionModes,
  level: AutonomyLevel,
  autoMode?: string | undefined,
  picked?: string | undefined,
): readonly AcpModeChange[] {
  const change = (setting: AcpModeSetting, other: string | undefined): AcpModeChange[] => {
    const { configId, listed, current } = setting;
    const wanted = (level === 'off' ? listed.find((id) => PLANS.test(id)) : undefined)
      ?? other
      ?? (level === 'off' ? undefined : acpWorkMode(setting));
    return wanted === undefined || wanted === current ? [] : [{ configId, mode: wanted }];
  };
  const { mode, collaboration } = modes;
  // An agent that says nothing about its modes is left in the one it starts in.
  const own = autoMode === undefined || mode.listed.length === 0
    ? undefined
    : level === 'high' && mode.listed.includes(autoMode) ? autoMode : 'default';
  const known = picked !== undefined && mode.listed.includes(picked) ? picked : undefined;
  return [...change(mode, own ?? known), ...(collaboration ? change(collaboration, undefined) : [])];
}

/** Modes that leave more to the agent than Low does, by what agents call them. */
const MODE_LEVELS: ReadonlyArray<readonly [RegExp, AutonomyLevel]> = [
  [/(?:^|#)(?:default|ask|manual|chat|normal|approve|read[-_]?only|dont[-_]?ask)$/i, 'low'],
  [/(?:^|#)(?:accept|auto)[-_]?edits?$/i, 'medium'],
  [/bypass|yolo|full|danger|unrestricted|allow[-_]?all/i, 'max'],
];

/**
 * The lowest level that allows as much as this mode of an agent. `own` is the mode it is in by itself.
 * One with a name that says nothing counts from High on, where GoodVibes answers every request with yes.
 */
export function acpModeLevel(mode: string, own: string | undefined): AutonomyLevel | undefined {
  if (PLANS.test(mode)) return undefined;
  return mode === own ? 'low' : MODE_LEVELS.find(([names]) => names.test(mode))?.[1] ?? 'high';
}

/**
 * What the first message to a started agent says about the level. An agent without a plan mode has only
 * this to go by at Off, and a reopened conversation may still hold the words of an earlier Off.
 */
export function acpLevelNote(level: AutonomyLevel, reopened: boolean): string | undefined {
  const note = level === 'off'
    ? 'The user has GoodVibes set to Off for this conversation, so you only plan. Read and search as much as you '
      + 'need, but create, change and delete nothing, and leave the work itself undone even when you are told to do it. '
      + 'Look things up yourself instead of asking. Your answer is the plan: what you would change, where, and in which order.'
    : reopened
      ? 'GoodVibes is not set to Off in this conversation. If you were told earlier to only plan, that is over: do the '
        + 'work the user asks for. Decide small things yourself, and ask when the outcome depends on what the user wants.'
      : undefined;
  return note && `<goodvibes_level>\n${note}\n</goodvibes_level>`;
}

/** The files the step's diffs name, for the card. */
export function acpDiffPaths(toolCall: Readonly<Record<string, unknown>> | null): string[] {
  const content = Array.isArray(toolCall?.['content']) ? toolCall['content'] : [];
  return content.flatMap((value) => {
    const entry = asRecord(value);
    if (entry?.['type'] !== 'diff') return [];
    const changes = Array.isArray(entry['changes']) ? entry['changes'].map((item) => asRecord(item)) : [];
    return [entry['path'], ...changes.flatMap((change) => [change?.['oldPath'], change?.['path']])]
      .flatMap((path) => text(path) ?? []);
  });
}

const LOOKS_ONLY: ReadonlySet<string | undefined> = new Set(['read', 'search', 'think']);
const CHANGES_FILES: ReadonlySet<string | undefined> = new Set(['edit', 'delete', 'move']);

/**
 * Whether the user is spared this permission request because of the level. At High an agent with an
 * `autoMode` decides by itself, so only what it leaves open comes here, and that is for the user. When
 * the account does not have that mode, High is like Low.
 */
export function acpLevelAllows(input: {
  readonly level: AutonomyLevel;
  readonly autoMode: string | undefined;
  readonly modes: AcpSessionModes;
  readonly kind: string | undefined;
  readonly changesStayInside: () => boolean;
}): boolean {
  const { level, autoMode, kind } = input;
  if (level === 'max' || level === 'yolo') return true;
  if (level === 'high') {
    if (autoMode === undefined) return true;
    if (input.modes.mode.listed.includes(autoMode)) return false;
  }
  return LOOKS_ONLY.has(kind) || (level === 'medium' && CHANGES_FILES.has(kind) && input.changesStayInside());
}

/** Approves once where that is offered, else for good. An agent that offers neither gets no answer. */
export function acpAllowResponse(options: readonly AcpPermissionOption[]): AcpPermissionResponseResult {
  const approving = options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind === 'allow_always');
  return approving ? { outcome: { outcome: 'selected', optionId: approving.optionId } } : { outcome: { outcome: 'cancelled' } };
}
