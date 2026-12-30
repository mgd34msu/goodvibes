/** What stands between the messages in the chat of the assistant: the day, what a message it wrote by itself is about, and what has happened meanwhile. */
import { aboutLine, canOpenAbout, clockTime, dayLine, openAboutLabel } from '@goodvibes/client-runtime';
import type { AssistantAbout } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import { stringToLine, type Line } from './cell-grid.ts';
import { clipText, wrapLines } from './surface-kit.ts';
import { ansiWrap, getThemeTokens, hexToFgSgr, type TuiThemePalette } from './themes.ts';
import { getDisplayWidth } from './width.ts';

export interface Aside {
  readonly messageId: string;
  readonly at: number;
  /** Its day begins with it. */
  readonly isNewDay: boolean;
  /** What it was written about by itself. */
  readonly unasked?: AssistantAbout | undefined;
  /** What it says has happened, in place of the message. */
  readonly happened?: (AssistantAbout & { readonly text: string }) | undefined;
}

/** In line with the text of the messages. */
const INDENT = '   ';
const GAP = '  ';

export function asideRows(
  { messageId, at, isNewDay, unasked, happened }: Aside,
  { theme, isPlain, cols }: { readonly theme: TuiThemePalette; readonly isPlain: boolean; readonly cols: number },
): readonly Line[] {
  const tokens = isPlain || !theme.accent ? undefined : getThemeTokens(theme);
  const muted = tokens ? hexToFgSgr(tokens.textMuted) : '';
  const link = `${tokens ? hexToFgSgr(tokens.info) : ''}\x1b[4m`;
  const room = Math.max(16, cols - INDENT.length - 1);
  const row = (text: string, about?: AssistantAbout): Line => {
    const line = stringToLine(`${INDENT}${ansiWrap(muted, text)}${about ? `${text ? GAP : ''}${ansiWrap(link, openAboutLabel(about))}` : ''}`, { width: cols, chrome: true, padChrome: true });
    if (about && line[0]) line[0].about = { messageId, about };
    return line;
  };
  const opened = (about: AssistantAbout): { readonly about: AssistantAbout | undefined; readonly width: number } =>
    (canOpenAbout(about) ? { about, width: GAP.length + getDisplayWidth(openAboutLabel(about)) } : { about: undefined, width: 0 });

  const rows: Line[] = [];
  if (isNewDay) rows.push(row(''), row(dayLine(at)), row(''));
  if (happened) {
    const { about, width } = opened(happened);
    const lines = wrapLines(`${clockTime(at)} · ${sanitizeDisplayText(happened.text).replace(/\s+/g, ' ').trim()}`, room);
    const last = lines.at(-1) ?? '';
    const fits = getDisplayWidth(last) + width <= room;
    rows.push(...lines.slice(0, -1).map((text) => row(text)), row(last, fits ? about : undefined), ...(about && !fits ? [row('', about)] : []), row(''));
  } else if (unasked) {
    const { about, width } = opened(unasked);
    rows.push(row(clipText(sanitizeDisplayText(aboutLine(unasked, at)).replace(/\s+/g, ' '), room - width), about));
  }
  return rows;
}
