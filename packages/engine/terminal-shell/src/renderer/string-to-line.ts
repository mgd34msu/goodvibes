import { requireDefined } from '@goodvibes/engine/platform/platform/utils';
import { createEmptyLine } from '@goodvibes/engine/platform/platform/types/grid';
import type { Line, Cell } from '@goodvibes/engine/platform/platform/types';
import { getDisplayWidth } from '@goodvibes/engine/platform/platform/utils/terminal-width';

export function stringToLine(text: string, width: number, style: Partial<Cell> = {}): Line {
    const line = createEmptyLine(width);
    let currentColumn = 0;
    for (const char of text) {
      if (currentColumn >= width) break;
      const code = char.codePointAt(0) ?? 0;
      if (code < 32 || (code >= 0x7f && code <= 0x9f)) continue;
      const charWidth = getDisplayWidth(char);
      if (charWidth <= 0) continue;
      if (currentColumn + charWidth > width) break;
      line[currentColumn] = {
        char,
        fg: style.fg || '',
        bg: style.bg || '',
        bold: style.bold || false,
        dim: style.dim || false,
        underline: style.underline || false,
        italic: style.italic || false,
        strikethrough: style.strikethrough || false
      };
      if (charWidth === 2 && currentColumn + 1 < width) {
        line[currentColumn + 1] = { ...requireDefined(line[currentColumn]), char: '' };
      }
      currentColumn += charWidth;
    }
    return line;
  }
