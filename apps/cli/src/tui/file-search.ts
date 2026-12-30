/** The files of the project that fit what is typed behind an `@`. */
import { whyNotDone } from '@goodvibes/client-runtime';
import { begunMention, completeMention, firstMarked, listedAs, mentionOf, typedName } from '@goodvibes/contracts/mentions';
import { findFilesHere, type FilePage } from '../mentioned-files.ts';
import type { SlashCompletionOverlayState } from './compositor.ts';
import { getActiveSession, isAnswering, sessionFolderHere, type TuiSessionActions, type TuiSessionState } from './tui-state.ts';

const PAGE = 30;
/** The most that one question can ask for. */
const LARGEST_PAGE = 400;

type Actions = Pick<TuiSessionActions, 'renderNow' | 'submitComposer'>;

interface Wanted {
  readonly host: number;
  readonly folder: string;
  readonly query: string;
}

type Found = Wanted & FilePage & { readonly problem?: string | undefined };

export interface FileSearch {
  /** What was found last, for the `@` in the message or for what was typed of it a moment ago. */
  found?: Found | undefined;
  /** What is typed now. The question for it ends with the next key. */
  asked?: { readonly wanted: Wanted; readonly stop: AbortController } | undefined;
  isAskingForMore: boolean;
  /** Tab or Enter was pressed before the answer was there, for this text. */
  pick?: { readonly key: 'tab' | 'return'; readonly text: string; readonly cursor: number } | undefined;
}

function wantedFiles(s: TuiSessionState): (Wanted & { /** As it stands there. */ readonly begun: string }) | undefined {
  if (s.closed || s.modal || s.activeWorkspaceModal || s.search.active || s.deps.sshActive || isAnswering(s) || getActiveSession(s).machine) return undefined;
  const text = s.composer.getDisplayText();
  // In a command such as `!npm i @types/node`, it names no file.
  const begun = text.startsWith('!') ? undefined : begunMention(text, s.composer.getCursor());
  return begun === undefined ? undefined : { host: s.hostGen, folder: sessionFolderHere(s), query: typedName(begun), begun };
}

const isSame = (one: Wanted | undefined, other: Wanted | undefined): boolean =>
  one?.host === other?.host && one?.folder === other?.folder && one?.query === other?.query;

/** Whether the files are there. While the project is still looked through, the file can be one that isn't found yet. */
const isAnswered = (found: Found | undefined, wanted: Wanted): boolean =>
  isSame(found, wanted) && !(found?.isListing && found.files.length === 0);

/** The file that Tab takes. */
const markedFile = (s: TuiSessionState): number =>
  (s.slashSelectionMoved ? s.slashCompletionIndex : firstMarked(s.fileSearch.found?.files ?? [], wantedFiles(s)?.begun ?? ''));

/** The list got longer or was made anew. The selection stays on its file. */
function replaceList(s: TuiSessionState, found: Found): void {
  const selected = s.slashSelectionMoved ? s.fileSearch.found?.files[s.slashCompletionIndex] : undefined;
  s.fileSearch.found = found;
  if (selected !== undefined) s.slashCompletionIndex = Math.max(0, found.files.indexOf(selected));
}

/** Called after every frame: asks for what is typed by now. */
export function lookForFiles(s: TuiSessionState, actions: Actions): void {
  const { fileSearch } = s;
  const wanted = wantedFiles(s);
  if (isSame(fileSearch.asked?.wanted, wanted)) return;
  fileSearch.asked?.stop.abort();
  fileSearch.asked = undefined;
  if (!wanted) {
    fileSearch.found = undefined;
    fileSearch.pick = undefined;
    return;
  }
  const stop = new AbortController();
  fileSearch.asked = { wanted, stop };
  const { folder, query } = wanted;
  const ask = (limit: number, wait = false): Promise<FilePage> => findFilesHere(s.client, folder, { query, limit, wait }, stop.signal);
  const showFirst = (found: FilePage & Pick<Found, 'problem'>): void => {
    fileSearch.found = { ...found, ...wanted };
    s.slashCompletionIndex = 0;
    s.slashSelectionMoved = false;
    s.lastSlashQuery = '';
    pickAsPressed(s, actions);
    actions.renderNow();
  };
  void (async () => {
    const first = await ask(PAGE);
    if (stop.signal.aborted) return;
    showFirst(first);
    if (!first.isListing) return;
    // The rest of the project is still being looked through. What can be found by now is shown meanwhile.
    await ask(1, true);
    const whole = await ask(Math.min(LARGEST_PAGE, Math.max(PAGE, fileSearch.found?.files.length ?? 0)));
    if (stop.signal.aborted) return;
    // The service can have begun to look anew, which isn't waited for
    replaceList(s, { ...whole, ...wanted, isListing: false });
    pickAsPressed(s, actions);
    actions.renderNow();
  })().catch((err: unknown) => {
    if (stop.signal.aborted) return;
    // A device without the right to it just has no list.
    showFirst({ files: [], problem: (err as { code?: string }).code === 'FORBIDDEN' ? undefined : whyNotDone("The files can't be listed", err) });
  });
}

/** The next files of the list, once the selection gets near its end. */
function lookForMoreFiles(s: TuiSessionState, actions: Actions): void {
  const { fileSearch } = s;
  const { found, asked } = fileSearch;
  if (found?.next === undefined || !asked || fileSearch.isAskingForMore) return;
  fileSearch.isAskingForMore = true;
  void findFilesHere(s.client, found.folder, { query: found.query, limit: PAGE, offset: found.next }, asked.stop.signal).then((page) => {
    if (fileSearch.found !== found) return;
    replaceList(s, { ...found, files: [...new Set([...found.files, ...page.files])], total: page.total ?? found.total, next: page.next });
    actions.renderNow();
  }).catch(() => {}).finally(() => { fileSearch.isAskingForMore = false; });
}

/** Up and Down in the list. It goes round only when all of it is here. */
export function moveInFiles(s: TuiSessionState, by: 1 | -1, actions: Actions): void {
  const { files = [], next } = s.fileSearch.found ?? {};
  const last = files.length - 1;
  const to = markedFile(s) + by;
  s.slashCompletionIndex = to > last ? (next === undefined ? 0 : last) : to < 0 ? (next === undefined ? last : 0) : to;
  s.slashSelectionMoved = true;
  if (s.slashCompletionIndex > last - PAGE / 2) lookForMoreFiles(s, actions);
  actions.renderNow();
}

/** Puts a file of the list in the place of what is typed of its name. False when it has none there. */
export function insertFile(s: TuiSessionState, index: number): boolean {
  const path = s.fileSearch.found?.files[index];
  if (path === undefined) return false;
  const { text, cursor } = completeMention(s.composer.getDisplayText(), s.composer.getCursor(), mentionOf(path));
  s.composer.setValue(text, cursor);
  return true;
}

/** Tab or Enter with the list as it is. Enter sends the message when the whole name stands there already. */
function pickFrom(s: TuiSessionState, key: 'tab' | 'return', begun: string, actions: Actions): boolean {
  const { files = [] } = s.fileSearch.found ?? {};
  if (key === 'return' && !s.slashSelectionMoved && files.some((path) => mentionOf(path) === begun)) return false;
  if (!insertFile(s, markedFile(s))) return false;
  actions.renderNow();
  return true;
}

function pickAsPressed(s: TuiSessionState, actions: Actions): void {
  const { pick, found } = s.fileSearch;
  const wanted = wantedFiles(s);
  if (!pick || !wanted || !isAnswered(found, wanted)) return;
  s.fileSearch.pick = undefined;
  if (pick.text !== s.composer.getDisplayText() || pick.cursor !== s.composer.getCursor()) return;
  if (!pickFrom(s, pick.key, wanted.begun, actions) && pick.key === 'return') actions.submitComposer();
}

/**
 * Tab or Enter behind an `@`. Before the files are there for what was typed, it counts once they are. False when the key
 * is for the message.
 */
export function pickFile(s: TuiSessionState, key: 'tab' | 'return', actions: Actions): boolean {
  const wanted = wantedFiles(s);
  if (!wanted) return false;
  if (isAnswered(s.fileSearch.found, wanted)) return pickFrom(s, key, wanted.begun, actions);
  s.fileSearch.pick = { key, text: s.composer.getDisplayText(), cursor: s.composer.getCursor() };
  actions.renderNow();
  return true;
}

const count = (n: number): string => n.toLocaleString('en-US');

/** The list as the popup shows it. */
export function filesFound(s: TuiSessionState): SlashCompletionOverlayState | undefined {
  const { found, pick } = s.fileSearch;
  if (!wantedFiles(s)) return undefined;
  if (!found) return pick ? { items: [], selectedIndex: 0, count: '', note: 'Looking through the project…' } : undefined;
  const { files, total, problem, isListing } = found;
  return {
    items: files.map((path) => ({ command: `@${listedAs(path)}`, summary: path.endsWith('/') ? 'folder' : 'attach workspace file' })),
    selectedIndex: markedFile(s),
    count: files.length === 0 ? '' : total === undefined || total <= files.length ? count(files.length) : `${count(files.length)} of ${count(total)}`,
    note: problem ?? (isListing ? 'Looking through the project…' : undefined),
  };
}
