/** What the agent's tools for changing files make of the bytes of one, wherever it is. */
import { diffOutput, diffText, MAX_ATTACHMENT_BYTES, type ToolOutput } from '@goodvibes/contracts';
import { parseJsonExactly } from '@goodvibes/redaction';
import { computeSingleEdit, exactPlaces, resolveEditText, type EditHints, type EditMatchMode, type EditOccurrence, type EditSite, type SiteDecision } from './edit-match.ts';
import { decodeFileText, encodeFileText, encodingName, shownFileText, type FileEncoding, type FileText } from './file-text.ts';
import { keptChange, takeBack, type KeptChange, type PlaceOfChange } from './undo-change.ts';

export interface WriteInput {
  readonly path: string;
  readonly content: string;
}

interface Texts {
  readonly target?: string | undefined;
  readonly find_base64?: string | undefined;
  readonly replacement?: string | undefined;
  readonly replace_base64?: string | undefined;
  readonly replaceAll?: boolean | undefined;
}

export interface EditInput extends Texts {
  readonly path: string;
  readonly occurrence?: EditOccurrence | undefined;
  readonly mode?: EditMatchMode | undefined;
  readonly caseSensitive?: boolean | undefined;
  readonly whitespaceSensitive?: boolean | undefined;
  readonly multiline?: boolean | undefined;
  readonly hints?: EditHints | undefined;
  readonly cellIndex?: number | undefined;
}

export interface MultiEditInput {
  readonly path: string;
  readonly edits: readonly Texts[];
}

export type FileChange =
  | { readonly tool: 'write'; readonly input: WriteInput }
  | { readonly tool: 'edit'; readonly input: EditInput }
  | { readonly tool: 'multi_edit'; readonly input: MultiEditInput };

type Bytes = Uint8Array<ArrayBuffer>;

export interface ChangedFile {
  readonly bytes: Bytes;
  readonly place: PlaceOfChange;
  readonly output: string;
  readonly summary: string;
  readonly shown?: ToolOutput | undefined;
  /** For a file whose changes can be taken back. */
  readonly kept?: KeptChange | 'too large' | undefined;
}

interface ChangedText extends FileText {
  readonly output: (sizeBytes: number) => string;
  readonly summary: string;
}

export type IsIntended = ((site: EditSite) => Promise<SiteDecision>) | undefined;

/** How much two texts of these lengths have in common at their beginnings, and at their ends behind that. `isSame`: from there on, and so much of them. */
function commonEnds(a: number, b: number, isSame: (inA: number, inB: number, size: number) => boolean): PlaceOfChange {
  const shorter = Math.min(a, b);
  // Much is compared at once, which takes no time, and then less and less where it is not the same.
  const sizes = [65_536, 4_096, 256, 16, 1];
  let [start, rest] = [0, 0];
  for (const size of sizes) while (start + size <= shorter && isSame(start, start, size)) start += size;
  for (const size of sizes) while (rest + size <= shorter - start && isSame(a - rest - size, b - rest - size, size)) rest += size;
  return { start, rest };
}

function placeOfChange(before: Uint8Array, after: Uint8Array): PlaceOfChange {
  const [first, second] = [before, after].map((one) => Buffer.from(one.buffer, one.byteOffset, one.byteLength)) as [Buffer, Buffer];
  return commonEnds(before.byteLength, after.byteLength, (inA, inB, size) => first.compare(second, inB, inB + size, inA, inA + size) === 0);
}

/** The lines that are shown around a change, the rest of the line it is in, and one more. */
const LINES_AROUND = 5;
/** Where more than this has changed, or the changes are that far apart, comparing would take longer than the change. */
const MOST_COMPARED_CHARS = MAX_ATTACHMENT_BYTES;

/** What changed in a file. */
function shownChange(path: string, before: string, after: string): ToolOutput | undefined {
  const common = commonEnds(before.length, after.length, (inA, inB, size) => before.slice(inA, inA + size) === after.slice(inB, inB + size));
  let { start } = common;
  const { rest } = common;
  for (let i = 0; i < LINES_AROUND; i += 1) start = start < 2 ? 0 : before.lastIndexOf('\n', start - 2) + 1;
  let end = before.length - rest;
  for (let i = 0; i < LINES_AROUND && end < before.length; i += 1) end = (before.indexOf('\n', end) + 1) || before.length;
  const [old, now] = [before.slice(start, end), after.slice(start, after.length - (before.length - end))];
  if (old.length + now.length > MOST_COMPARED_CHARS) return undefined;
  let firstLine = 1;
  for (let at = before.indexOf('\n'); at >= 0 && at < start; at = before.indexOf('\n', at + 1)) firstLine += 1;
  return diffOutput([{ path, hunks: diffText(old, now, firstLine, shownFileText) }]);
}

/** The text as bytes in this encoding, or why it can't be saved. */
function bytesToSave(path: string, text: string, encoding: FileEncoding): Buffer<ArrayBuffer> | string {
  const encoded = encodeFileText(text, encoding);
  if (encoded.ok) return encoded.bytes;
  const some = encoded.missing.slice(0, 5).map((letter) => `"${letter}"`).join(', ');
  return `"${path}" is saved as ${encodingName(encoding)}, which has no ${some}. Nothing was changed. Use other characters, or convert the file to UTF-8 first.`;
}

function overwrite({ path, content }: WriteInput, before: FileText): ChangedText {
  // A whole new text may need characters the old encoding doesn't have. Then it becomes UTF-8.
  const encoding = before.encoding !== 'utf8-mixed' && encodeFileText(content, before.encoding).ok ? before.encoding : 'utf8';
  return {
    text: content,
    encoding,
    output: (sizeBytes) => `Wrote ${sizeBytes} bytes to ${path}${encoding === 'utf8' ? '' : ` (still as ${encodingName(encoding)})`}`,
    summary: path,
  };
}

const textsOf = ({ target, find_base64, replacement, replace_base64 }: Texts): ReturnType<typeof resolveEditText> =>
  resolveEditText({ find: target, find_base64, replace: replacement, replace_base64 });

function editOften({ path, edits }: MultiEditInput, { text: before, encoding }: FileText): ChangedText | string {
  let text = before;
  for (const [i, edit] of edits.entries()) {
    // Not as in `edit`, where nothing instead of the text means to delete it: of several edits, one is easily left half done.
    if (edit.replacement === undefined && edit.replace_base64 === undefined) return `Edit #${i + 1} has no replacement; no edits applied.`;
    const texts = textsOf(edit);
    if (!texts.ok) return `Edit #${i + 1}: ${texts.error} No edits applied.`;
    const { places, put } = exactPlaces(text, texts);
    if (places.length === 0) return `Edit #${i + 1} target not found in ${path}; no edits applied.`;
    if (places.length > 1 && !edit.replaceAll) return `Edit #${i + 1} matched ${places.length} times in ${path}; add context or set replaceAll.`;
    const done = put(places);
    if ('error' in done) return `Edit #${i + 1}: ${done.error}`;
    text = done.text;
  }
  return { text, encoding, output: () => `Applied ${edits.length} edits to ${path}`, summary: `${path} (${edits.length} edits)` };
}

interface Cell {
  source?: string | string[];
}

interface Notebook {
  readonly cells: Cell[];
}

const sourceOf = ({ source = '' }: Cell): string => (Array.isArray(source) ? source.join('') : source);
const linesOf = (source: string): string[] => source.split(/(?<=\n)/);

/** Undefined for a file that is none, or is damaged. Such a one is changed as a text. */
function notebookIn(path: string, text: string): Notebook | undefined {
  if (!path.toLowerCase().endsWith('.ipynb')) return undefined;
  try {
    const parsed = parseJsonExactly(text);
    return parsed && typeof parsed === 'object' && Array.isArray(Reflect.get(parsed, 'cells')) ? parsed as Notebook : undefined;
  } catch {
    return undefined;
  }
}

/** The notebook as it is saved: indented as the file was, with the same line breaks and the same end. */
function notebookText(notebook: Notebook, before: string): string {
  const [, lineBreak = '\n', indentation] = /^\s*\{(\r?\n)([ \t]*)/.exec(before) ?? [];
  // Within the texts of a notebook every line break is written as `\n`, so these are only the ones between its lines.
  return JSON.stringify(notebook, null, indentation).replaceAll('\n', lineBreak) + before.slice(before.trimEnd().length);
}

/** Those of the places that are meant, or why that can't be told. */
function chosen<T>(places: readonly T[], { occurrence, replaceAll }: EditInput): readonly T[] | string {
  const wanted = occurrence ?? (replaceAll ? 'all' : undefined);
  if (wanted === 'all') return places;
  if (wanted === 'first') return places.slice(0, 1);
  if (wanted === 'last') return places.slice(-1);
  if (typeof wanted === 'number') {
    const place = places[wanted - 1];
    return place === undefined ? `Requested occurrence ${wanted} out of range (matched ${places.length} times).` : [place];
  }
  return places.length > 1 ? `Ambiguous notebook edit: target matched ${places.length} times. Pass cellIndex, occurrence, or replaceAll: true.` : places;
}

/** Changes the cells, and says what was done or why nothing was. */
function editCells({ cells }: Notebook, input: EditInput): { readonly output: string; readonly summary: string } | string {
  const { path, cellIndex, target, find_base64 } = input;
  const cell = cellIndex === undefined ? undefined : cells[cellIndex];
  if (cellIndex !== undefined && !cell) return `Notebook cell ${cellIndex} out of range (0..${cells.length - 1})`;
  const isWholeCell = cell !== undefined && target === undefined && find_base64 === undefined;
  if (!cell && !target && !find_base64) return 'target, find_base64, or cellIndex is required for notebook edits';
  const texts = textsOf(isWholeCell ? { ...input, target: 'all of it' } : input);
  if (!texts.ok) return texts.error;
  if (isWholeCell) {
    cell.source = linesOf(texts.replace);
    return { output: `Updated notebook ${path} cell ${cellIndex}`, summary: `${path}[${cellIndex}]` };
  }
  const all = (cell ? [cell] : cells).flatMap((one) => {
    const { places, put } = exactPlaces(sourceOf(one), texts);
    return places.map((place) => ({ cell: one, place, put }));
  });
  if (all.length === 0) return cell ? `Target not found in notebook cell ${cellIndex}` : `Target not found in notebook ${path} cells.`;
  const places = chosen(all, input);
  if (typeof places === 'string') return places;
  for (const [one, put] of new Map(places.map((found) => [found.cell, found.put]))) {
    const done = put(places.filter((found) => found.cell === one).map(({ place }) => place));
    if ('error' in done) return `Cell ${cells.indexOf(one)} of notebook ${path}: ${done.error}`;
    one.source = linesOf(done.text);
  }
  if (cell) return { output: `Updated notebook ${path} cell ${cellIndex}`, summary: `${path}[${cellIndex}]` };
  const count = `${places.length} replacement${places.length === 1 ? '' : 's'}`;
  return { output: `Updated notebook ${path} (cell ${places[0] ? cells.indexOf(places[0].cell) : 0}, ${count})`, summary: path };
}

async function edit(input: EditInput, { text, encoding }: FileText, isIntended: IsIntended): Promise<ChangedText | string> {
  const { path } = input;
  const notebook = notebookIn(path, text);
  if (notebook) {
    const done = editCells(notebook, input);
    return typeof done === 'string' ? done : { text: notebookText(notebook, text), encoding, output: () => done.output, summary: done.summary };
  }
  if (!input.target && !input.find_base64) return 'target or find_base64 is required for non-notebook edits';
  const { status, updatedContent, error, replacements, warnings } = await computeSingleEdit(text, {
    path,
    find: input.target,
    find_base64: input.find_base64,
    replace: input.replacement,
    replace_base64: input.replace_base64,
    occurrence: input.occurrence ?? (input.replaceAll ? 'all' : undefined),
    hints: input.hints,
    match: {
      mode: input.mode,
      case_sensitive: input.caseSensitive,
      whitespace_sensitive: input.whitespaceSensitive,
      multiline: input.multiline,
    },
  }, { isIntended });
  if (status !== 'applied' || updatedContent === undefined) return [error ?? `Edit failed (${status}) in ${path}`, ...warnings].join('\n');
  const warned = warnings.length > 0 ? `\nWarnings:\n- ${warnings.join('\n- ')}` : '';
  return { text: updatedContent, encoding, output: () => `Updated ${path} (${replacements} replacement${replacements === 1 ? '' : 's'})${warned}`, summary: path };
}

/** What a file is to hold after a change, or why it stays as it is. `maxKept`: how much memory it may take to keep what was there before. */
export async function changeBytes({ tool, input }: FileChange, bytes: Bytes, isIntended: IsIntended, maxKept = 0): Promise<ChangedFile | string> {
  const before = decodeFileText(bytes);
  const changed = tool === 'write' ? overwrite(input, before) : tool === 'edit' ? await edit(input, before, isIntended) : editOften(input, before);
  if (typeof changed === 'string') return changed;
  const { path } = input;
  const after = bytesToSave(path, changed.text, changed.encoding);
  if (typeof after === 'string') return after;
  const place = placeOfChange(bytes, after);
  return {
    bytes: after,
    place,
    output: changed.output(after.byteLength),
    summary: changed.summary,
    shown: shownChange(path, before.text, changed.text),
    kept: maxKept > 0 ? keptChange(bytes, after, place, maxKept) : undefined,
  };
}

export interface RestoredFile {
  readonly bytes: Bytes;
  /** What was changed since then is still in it. */
  readonly isLater: boolean;
  readonly shown?: ToolOutput | undefined;
}

/** What a file is to hold when a change is taken back, or why it stays as it is. Without `now` it is gone. */
export function restoreBytes(path: string, change: KeptChange, now: Bytes | undefined): RestoredFile | string {
  const taken = takeBack(change, now);
  if (taken === 'gone') return `${path} is gone, and it was too large to be kept as a whole.`;
  if (taken === 'mixed') {
    return `The changes made to ${path} since that edit touch the same lines or can't be told apart from it, so nothing was undone. Use \`edit\` to change it back by hand.`;
  }
  const { content, isLater } = taken;
  const bytes = 'text' in content ? bytesToSave(path, content.text, content.encoding) : content;
  if (typeof bytes === 'string') return bytes;
  return { bytes, isLater, shown: now && shownChange(path, decodeFileText(now).text, 'text' in content ? content.text : decodeFileText(content).text) };
}
