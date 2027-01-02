/** Rows in the chat that do something when they are clicked, or chosen with the keys. */
import { stringToLine, type Line, type OfferedWay, type WayOn } from './cell-grid.ts';
import { wrapLines } from './surface-kit.ts';
import { ansiWrap, getThemeTokens, hexToFgSgr, type TuiThemePalette } from './themes.ts';

/** Below the text of the reason a reply failed for. */
const INDENT = ' '.repeat(7);

export interface OfferedLook {
  readonly theme: TuiThemePalette;
  readonly isPlain: boolean;
  readonly cols: number;
}

/** Draws a text below what is offered, or with `way` a row that does something. Only the first of its rows can be selected where it takes several. */
export function offeredRows(offered: Omit<OfferedWay, 'way'>, { theme, isPlain, cols }: OfferedLook): (text: string, way?: WayOn) => Line[] {
  const tokens = isPlain || !theme.accent ? undefined : getThemeTokens(theme);
  const faint = tokens ? hexToFgSgr(tokens.textFaint) : '';
  const link = tokens ? `${hexToFgSgr(tokens.info)}\x1b[4m` : '';
  return (text, way) => {
    const mark = way ? '→ ' : '';
    return wrapLines(text, Math.max(8, cols - INDENT.length - mark.length)).map((part, at) => {
      const painted = way ? `${at === 0 ? ansiWrap(faint, '→') : ' '} ${ansiWrap(link, part)}` : ansiWrap(faint, part);
      const line = stringToLine(`${INDENT}${painted}`, { width: cols, chrome: true, padChrome: true });
      if (line[0]) line[0].offers = { ...offered, way: at === 0 ? way : undefined };
      return line;
    });
  };
}

/** `key` leads to the rows, and is empty when it was taken from that. */
export const howToChoose = (count: number, key: string): string => `Click ${count > 1 ? 'one' : 'it'}${key ? `, or press ${key} and Enter` : ''}`;
