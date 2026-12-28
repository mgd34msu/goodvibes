/** What stands under a reply that failed: why, and a row for each thing that can be done about it. */
import { classifyTurnFailure, type ClassifiedTurnFailure } from '@goodvibes/client-runtime/turn-failure';
import { failureInWords } from '@goodvibes/contracts';
import { plainLines } from './ansi-sanitize.ts';
import type { WayOn } from './cell-grid.ts';
import { howToChoose, offeredRows } from './offered-rows.ts';
import { ansiWrap, getThemeTokens, hexToFgSgr, type TuiThemePalette } from './themes.ts';
import type { TranscriptRow } from './wrap-cache.ts';

export interface FailedReply {
  readonly id: string;
  readonly reason: string;
  /** A program answers here, with an account of its own. */
  readonly isOfProgram: boolean;
  /** The message it answers is one of the person's. */
  readonly canRetry: boolean;
  /** This connection may not sign in or change settings. */
  readonly isLimited: boolean;
  /** The key that goes to these rows. */
  readonly key: string;
}

function waysOn({ isOfProgram, canRetry, isLimited }: FailedReply, failure: ClassifiedTurnFailure): ReadonlyArray<readonly [way: WayOn, label: string]> {
  const inTheChat = [
    ...(failure.canRetry && canRetry ? [['retry', 'Try again'] as const] : []),
    ...(failure.canSwitchModel ? [['model', 'Choose another model'] as const] : []),
  ];
  if (isLimited) return inTheChat;
  return [
    ...inTheChat,
    ...(failure.canSignIn ? [['sign-in', isOfProgram ? 'Sign in' : 'Sign in or enter a key'] as const] : []),
    ...(failure.settings === 'connection' ? [['connection', 'Open the connection\'s settings'] as const] : []),
    ...(failure.settings === 'agents' ? [['connection', 'Open the settings of the agents'] as const] : []),
    ...(failure.settings === 'permissions' ? [['permissions', 'Open the permission settings'] as const] : []),
  ];
}

export function failedReplyRows(reply: FailedReply, theme: TuiThemePalette, isPlain: boolean, cols: number): readonly TranscriptRow[] {
  const error = isPlain || !theme.accent ? '' : hexToFgSgr(getThemeTokens(theme).error, { bold: true });
  const rowsOf = offeredRows({ replyId: reply.id, reason: reply.reason }, { theme, isPlain, cols });
  const failure = classifyTurnFailure(reply.reason);
  const ways = waysOn(reply, failure);
  // What a program said last keeps its lines.
  const [reason = '', ...more] = plainLines(failureInWords(reply.reason)).filter((line) => line.trim());
  return [
    '',
    `  ${ansiWrap(error, `✕ ${reason.trim()}`)}`,
    ...more.map((line) => `    ${ansiWrap(error, line)}`),
    ...(failure.beforeRetry && ways.some(([way]) => way === 'retry') ? rowsOf(failure.beforeRetry) : []),
    ...ways.flatMap(([way, label]) => rowsOf(label, way)),
    ...(ways.length > 0 ? rowsOf(howToChoose(ways.length, reply.key)) : []),
    '',
  ];
}
