/** What stands under a reply that failed: why, and a row for each thing that can be done about it. */
import { classifyTurnFailure, type ClassifiedTurnFailure } from '@goodvibes/client-runtime/turn-failure';
import { failureInWords } from '@goodvibes/contracts';
import { plainLines } from './ansi-sanitize.ts';
import { stringToLine, type Line, type WayOn } from './cell-grid.ts';
import { wrapLines } from './surface-kit.ts';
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

/** Below the text of the reason. */
const INDENT = ' '.repeat(7);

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
  const tokens = isPlain || !theme.accent ? undefined : getThemeTokens(theme);
  const faint = tokens ? hexToFgSgr(tokens.textFaint) : '';
  const link = tokens ? `${hexToFgSgr(tokens.info)}\x1b[4m` : '';
  const error = tokens ? hexToFgSgr(tokens.error, { bold: true }) : '';
  /** Only its first row can be selected where a text takes several. */
  const rowsOf = (text: string, way?: WayOn): Line[] => {
    const mark = way ? '→ ' : '';
    return wrapLines(text, Math.max(8, cols - INDENT.length - mark.length)).map((part, at) => {
      const painted = way ? `${at === 0 ? ansiWrap(faint, '→') : ' '} ${ansiWrap(link, part)}` : ansiWrap(faint, part);
      const line = stringToLine(`${INDENT}${painted}`, { width: cols, chrome: true, padChrome: true });
      if (line[0]) line[0].offers = { replyId: reply.id, way: at === 0 ? way : undefined, reason: reply.reason };
      return line;
    });
  };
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
    ...(ways.length > 0 ? rowsOf(`Click ${ways.length > 1 ? 'one' : 'it'}, or press ${reply.key} and Enter`) : []),
    '',
  ];
}
