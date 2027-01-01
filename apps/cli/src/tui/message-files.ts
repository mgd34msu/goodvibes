/** The files that came with a message, and those that tool calls brought to a reply: opened with the desktop's app for them, shown here as text, or saved. */
import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { fileText, firstChars } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './ansi-sanitize.ts';
import type { MessageFile } from './cell-grid.ts';
import { hasDesktop, openWithDesktop } from './table-export.ts';
import { plainLines } from './ansi-sanitize.ts';
import { beginDownload, FOR_THE_DESKTOP, MAX_TEXT_CHARS, placeToOpen } from './file-downloads.ts';
import { collapseHome } from './splash.ts';
import type { TuiSessionActions, TuiSessionState } from './tui-state.ts';

type Actions = Pick<TuiSessionActions, 'renderNow' | 'setTransientStatus'>;

/** It says how far it is until something else is said. */
const FETCHING_MS = 60_000;

/** Those that are fetched right now. A second press doesn't begin again. */
const onTheWay = new Set<string>();

async function once(tui: TuiSessionState, actions: Actions, file: MessageFile, use: () => Promise<string | undefined>): Promise<void> {
  const key = `${file.messageId}\0${file.fileId}`;
  if (onTheWay.has(key)) return;
  onTheWay.add(key);
  let said: string | undefined;
  try {
    said = await use();
  } catch (err) {
    said = `Could not get ${sanitizeDisplayText(file.name)}: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    onTheWay.delete(key);
  }
  if (tui.closed) return;
  if (said !== undefined) {
    actions.setTransientStatus(said);
  } else if (tui.statusMessage?.startsWith('Fetching ')) {
    tui.statusMessage = undefined;
    actions.renderNow();
  }
}

async function* pieces(tui: TuiSessionState, actions: Actions, { sessionId, messageId, fileId, sizeBytes, ...file }: MessageFile): AsyncGenerator<Uint8Array> {
  const { largeFilePieces } = await import('@goodvibes/client-runtime/chunked-file-transfer');
  const name = sanitizeDisplayText(file.name);
  let bytes = 0;
  actions.setTransientStatus(`Fetching ${name}…`, FETCHING_MS);
  for await (const base64 of largeFilePieces(tui.client, { sessionId, messageId, fileId })) {
    const piece = Buffer.from(base64, 'base64');
    bytes += piece.length;
    if (bytes < sizeBytes) actions.setTransientStatus(`Fetching ${name}… ${Math.floor((bytes / sizeBytes) * 100)}%`, FETCHING_MS);
    yield piece;
  }
}

/** The text of a file, as much of it as can be read here. Undefined when it holds something else. */
async function textOf(tui: TuiSessionState, actions: Actions, file: MessageFile): Promise<string | undefined> {
  const read: Uint8Array[] = [];
  let count = 0;
  for await (const piece of pieces(tui, actions, file)) {
    read.push(piece);
    count += piece.length;
    if (count >= MAX_TEXT_CHARS) break;
  }
  const bytes = Buffer.concat(read);
  const isWhole = count >= file.sizeBytes;
  // Not in the middle of a letter.
  const text = fileText(isWhole ? bytes : bytes.subarray(0, bytes.lastIndexOf(10) + 1 || bytes.length), file.mimeType);
  if (text === undefined || (isWhole && text.length <= MAX_TEXT_CHARS)) return text;
  return `${firstChars(text, MAX_TEXT_CHARS)}\n\n[The file goes on. Save it to read the rest.]`;
}

export function openMessageFile(tui: TuiSessionState, actions: Actions, file: MessageFile): void {
  const name = sanitizeDisplayText(file.name);
  const chat = tui.activeSessionId;
  void once(tui, actions, file, async () => {
    if (FOR_THE_DESKTOP.test(file.name)) {
      const isHere = tui.deps.openFile !== undefined || hasDesktop();
      if (isHere) {
        // The ids of some programs' calls are longer than a name of a folder can be.
        const id = createHash('sha256').update(`${file.messageId}\0${file.fileId}`).digest('hex').slice(0, 32);
        const path = await placeToOpen(tui.dataDir, { id, filename: file.name, sizeBytes: file.sizeBytes }, async (write) => {
          for await (const piece of pieces(tui, actions, file)) await write(piece);
        });
        if (tui.deps.openFile?.(path) ?? openWithDesktop(path, tui.cwd)) return `Opened ${name}`;
      }
      return `There is no desktop here to open ${name}. Press s to save it.`;
    }
    const text = await textOf(tui, actions, file);
    if (text === undefined) return `${name} holds no text that can be shown. Press s to save it.`;
    // Something else was opened meanwhile.
    if (tui.modal || tui.activeWorkspaceModal || tui.activeSessionId !== chat) return undefined;
    tui.keybindings.cancelLeader();
    tui.modalGen += 1;
    tui.modal = {
      kind: 'surface',
      title: name,
      query: '',
      items: [],
      selectedIndex: 0,
      bodyLines: plainLines(text),
    };
    return undefined;
  });
}

export function saveMessageFile(tui: TuiSessionState, actions: Actions, file: MessageFile): void {
  void once(tui, actions, file, async () => {
    const coming = await beginDownload(file.name, file.sizeBytes, { isFromOutside: true });
    try {
      for await (const piece of pieces(tui, actions, file)) await coming.write(piece);
      const path = await coming.finish();
      return `Saved as ${basename(path)} in ${collapseHome(dirname(path))}`;
    } catch (err) {
      await coming.drop();
      throw err;
    }
  });
}
