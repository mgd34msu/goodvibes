/** What stands under a message of the user's that came with files: a row for each, to open or save it. */
import { fileSizeText, type MessageRecord } from '@goodvibes/contracts';
import { stringToLine, type Line } from './cell-grid.ts';
import { clipText } from './surface-kit.ts';
import { ansiWrap, getThemeTokens, hexToFgSgr, type TuiThemePalette } from './themes.ts';

/** In line with the text of the message. */
const INDENT = ' '.repeat(5);

export function messageFileRows(
  { id: messageId, sessionId, attachments = [] }: Pick<MessageRecord, 'id' | 'sessionId' | 'attachments'>,
  theme: TuiThemePalette,
  isPlain: boolean,
  cols: number,
): readonly Line[] {
  const tokens = isPlain || !theme.accent ? undefined : getThemeTokens(theme);
  const muted = tokens ? hexToFgSgr(tokens.textMuted) : '';
  return attachments.map(({ id: fileId, name, mimeType, sizeBytes, dataBase64, storedAs, dataLeftOut }) => {
    const [kind, size] = [mimeType.startsWith('image/') ? 'Picture' : 'File', fileSizeText(sizeBytes)];
    const shownName = clipText(name, Math.max(1, cols - INDENT.length - kind.length - size.length - 5));
    const line = stringToLine(
      `${INDENT}${ansiWrap(muted, kind)} ${ansiWrap(tokens ? hexToFgSgr(tokens.text) : '', shownName)}${ansiWrap(muted, `, ${size}`)}`,
      { width: cols, chrome: true, padChrome: true },
    );
    // Messages from long ago can have the name alone.
    const isThere = dataBase64 !== undefined || storedAs !== undefined || dataLeftOut === true;
    if (isThere && line[0]) line[0].file = { sessionId, messageId, fileId, name, mimeType, sizeBytes };
    return line;
  });
}
