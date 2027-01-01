/** What the agent's tools for changing files make of the bytes of one, wherever it is. */
import { diffOutput, diffText, MAX_ATTACHMENT_BYTES, type ToolOutput } from '@goodvibes/contracts';
import { withPlainBreaks } from './edit-line-breaks.ts';
import {
  aboutFit, computeSingleEdit, exactPlaces, resolveEditText, type ComputeEditResult, type EditHints, type EditMatchMode, type EditMatchSpan, type EditOccurrence, type EditSite,
  type EditSpec, type Fit, type SiteDecision,
} from './edit-match.ts';
import { decodeFileText, encodeFileText, encodingName, shownFileText, type FileEncoding, type FileText } from './file-text.ts';
import { notebookIn, type Notebook, type NotebookCell } from './notebook-cells.ts';
import { commonEnds, commonEndsOfTexts, keptChange, takeBack, type ChangeToTakeBack, type KeptChange, type PlaceOfChange } from './edit-undo.ts';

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
  readonly kept?: KeptChange | undefined;
}

interface ChangedText extends FileText {
  readonly output: (sizeBytes: number) => string;
  readonly summary: string;
}

export type IsIntended = ((site: EditSite) => Promise<SiteDecision>) | undefined;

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
  const common = commonEndsOfTexts(before, after);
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

const listed = (warnings: readonly string[]): string => (warnings.length > 0 ? `\nWarnings:\n- ${warnings.join('\n- ')}` : '');

function editOften({ path, edits }: MultiEditInput, { text: before, encoding }: FileText): ChangedText | string {
  let text = before;
  let fits: readonly Fit[] = [];
  for (const [i, edit] of edits.entries()) {
    // Not as in `edit`, where nothing instead of the text means to delete it: of several edits, one is easily left half done.
    if (edit.replacement === undefined && edit.replace_base64 === undefined) return `Edit #${i + 1} has no replacement; no edits applied.`;
    const texts = textsOf(edit);
    if (!texts.ok) return `Edit #${i + 1}: ${texts.error} No edits applied.`;
    const { places, put } = exactPlaces(text, texts);
    if (places.length === 0) return `Edit #${i + 1} target not found in ${path}; no edits applied.`;
    if (places.length > 1 && !edit.replaceAll) return `Edit #${i + 1} matched ${places.length} times in ${path}; add context or set replaceAll.`;
    const done = put(places);
    const now = done.linesNow(fits.flatMap(({ unclear }) => unclear));
    fits = [...fits.map(({ isMoved, unclear }) => ({ isMoved, unclear: [...new Set(unclear.map((line) => now.get(line) ?? line))] })), done.fit];
    text = done.text;
  }
  const warnings = fits.flatMap((fit, i) => aboutFit(fit).map((warning) => `Edit #${i + 1}: ${warning}`));
  return { text, encoding, output: () => `Applied ${edits.length} edits to ${path}${listed(warnings)}`, summary: `${path} (${edits.length} edits)` };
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

interface EditedCells {
  /** What the changed cells say now. */
  readonly sources: ReadonlyMap<NotebookCell, string>;
  readonly output: string;
  readonly summary: string;
}

const specOf = ({ path, target, find_base64, replacement, replace_base64, hints, mode, caseSensitive, whitespaceSensitive, multiline }: EditInput): EditSpec => ({
  path,
  find: target,
  find_base64,
  replace: replacement,
  replace_base64,
  hints,
  match: { mode, case_sensitive: caseSensitive, whitespace_sensitive: whitespaceSensitive, multiline },
});

/** What was found in a cell. */
interface CellMatch {
  readonly index: number;
  readonly places: readonly EditMatchSpan[];
  /** With the new text at every one of the places. */
  readonly result: ComputeEditResult;
  /** Those that are about this cell, or `elsewhere` when no place in it can be meant. */
  readonly hints: EditHints | 'elsewhere';
}

/** What was looked for as it was meant comes before what was only found in another way. */
const WAYS: readonly ComputeEditResult['usedFallback'][] = [undefined, 'exact_from_ast', 'whitespace', 'fuzzy_line'];

const named = (indexes: readonly number[]): string =>
  indexes.length === 1 ? `cell ${indexes[0]}` : `cells ${indexes.slice(0, -1).join(', ')} and ${indexes.at(-1)}`;

/** The cells as one file, one after the other: what is behind a place in one of them is also in all that follow. */
async function findInCells(cells: readonly NotebookCell[], input: EditInput): Promise<readonly CellMatch[]> {
  const spec = specOf(input);
  const { after, before } = spec.hints ?? {};
  const firstWith = (hint: string | undefined): number => {
    const text = hint && withPlainBreaks(hint);
    return text ? cells.findIndex(({ source }) => withPlainBreaks(source).includes(text)) : -1;
  };
  const [from, to] = [firstWith(after), firstWith(before)];
  const found: CellMatch[] = [];
  for (const [index, { source }] of cells.entries()) {
    if (input.cellIndex !== undefined && index !== input.cellIndex) continue;
    const isElsewhere = (from >= 0 && index < from) || (to >= 0 && index > to);
    const hints = isElsewhere ? 'elsewhere' : {
      ...spec.hints,
      // The line is one of the file, and not of the cell.
      near_line: undefined,
      after: from >= 0 && index > from ? undefined : after,
      before: to >= 0 && index < to ? undefined : before,
    };
    let places: readonly EditMatchSpan[] = [];
    const result = await computeSingleEdit(source, { ...spec, hints: hints === 'elsewhere' ? undefined : hints, occurrence: (all) => (places = all) });
    found.push({ index, places, result, hints });
  }
  return found;
}

function notFound(found: readonly CellMatch[], { path, cellIndex }: EditInput, problems: readonly string[]): string {
  const where = cellIndex === undefined ? `notebook ${path} cells` : `notebook cell ${cellIndex}`;
  // Without the closest places, it was found and the hints were not right.
  const excluded = found.filter(({ result }) => result.status === 'applied' || !result.nearestWindows);
  const closest = found
    .flatMap(({ index, result }) => (result.nearestWindows ?? []).map((window) => ({ index, ...window })))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ index, startLine, score, preview }) => `cell ${index}, line ${startLine} (${Math.round(score * 100)}% alike): ${preview.split('\n', 1)[0]}`);
  const reason = excluded.length > 0
    ? `Target matched in ${named(excluded.map(({ index }) => index))} of notebook ${path}, but no place satisfied the provided hints.`
    : `Target not found in ${where}.${closest.length > 0 ? ` Closest windows:\n${closest.join('\n')}` : ''}`;
  return [reason, ...new Set([...found.flatMap(({ result }) => result.warnings), ...problems])].join('\n');
}

/** Changes the cells, or says why nothing was done. */
async function editCells(notebook: Notebook, input: EditInput, isIntended: IsIntended): Promise<EditedCells | string> {
  const { cells } = notebook;
  const { path, cellIndex, target, find_base64, hints } = input;
  const cell = cellIndex === undefined ? undefined : cells[cellIndex];
  if (cellIndex !== undefined && !cell) return `Notebook cell ${cellIndex} out of range (0..${cells.length - 1})`;
  if (!cell && !target && !find_base64) return 'target, find_base64, or cellIndex is required for notebook edits';
  const inCell = { output: `Updated notebook ${path} cell ${cellIndex}`, summary: `${path}[${cellIndex}]` };
  if (cell && target === undefined && find_base64 === undefined) {
    const texts = textsOf({ ...input, target: 'all of it' });
    return texts.ok ? { sources: new Map([[cell, texts.replace]]), ...inCell } : texts.error;
  }
  const edited = (done: readonly { readonly index: number; readonly result: ComputeEditResult }[]): EditedCells => {
    const count = done.reduce((sum, { result }) => sum + result.replacements, 0);
    const warnings = listed(done.flatMap(({ index, result }) => result.warnings.map((warning) => `Cell ${index}: ${warning}`)));
    return {
      sources: new Map(done.map(({ index, result }) => [cells[index]!, result.updatedContent ?? cells[index]!.source])),
      ...(cell ? inCell : { summary: path }),
      output: `${cell ? inCell.output : `Updated notebook ${path} (${named(done.map(({ index }) => index))}, ${count} replacement${count === 1 ? '' : 's'})`}${warnings}`,
    };
  };

  const found = await findInCells(cells, input);
  const failed = found.find(({ result }) => result.status === 'failed')?.result.error;
  if (failed) return failed;
  const meant = found.filter(({ result, hints: own }) => result.status === 'applied' && own !== 'elsewhere');
  const way = WAYS.find((one) => meant.some(({ result }) => result.usedFallback === one));
  let all = meant.filter(({ result }) => result.usedFallback === way).flatMap((match) => match.places.map((place) => ({ match, place })));
  const nearLine = hints?.near_line;
  if (nearLine !== undefined && all.length > 1) {
    const distances = all.map(({ match, place }) => Math.abs(notebook.lineInFile(match.index, place.start) - nearLine));
    const shortest = distances.reduce((one, other) => Math.min(one, other));
    all = all.filter((_, i) => distances[i] === shortest);
  }
  if (all.length === 0) {
    const problems: string[] = [];
    const [best, second] = found.every(({ result }) => result.nearestWindows) ? found.toSorted((a, b) => scoreOf(b) - scoreOf(a)) : [];
    if (isIntended && input.mode === 'fuzzy' && best && best.hints !== 'elsewhere' && scoreOf(best) > (second ? scoreOf(second) : 0)) {
      const result = await computeSingleEdit(cells[best.index]!.source, { ...specOf(input), hints: best.hints }, {
        isIntended: (site) => isIntended({ ...site, file: `${path}, cell ${best.index}` }),
      });
      if (result.status === 'applied') return edited([{ index: best.index, result }]);
      problems.push(...result.warnings);
    }
    return notFound(found, input, problems);
  }
  const places = chosen(all, input);
  if (typeof places === 'string') return places;
  const done: { readonly index: number; readonly result: ComputeEditResult }[] = [];
  for (const match of new Set(places.map((one) => one.match))) {
    const { index, result } = match;
    const starts = new Set(places.filter((one) => one.match === match).map(({ place }) => place.start));
    done.push({
      index,
      result: starts.size === match.places.length
        ? result
        : await computeSingleEdit(cells[index]!.source, { ...specOf(input), hints: undefined, occurrence: (ones) => ones.filter(({ start }) => starts.has(start)) }),
    });
  }
  return edited(done);
}

const scoreOf = ({ result }: CellMatch): number => result.nearestWindows?.[0]?.score ?? 0;

async function edit(input: EditInput, { text, encoding }: FileText, isIntended: IsIntended): Promise<ChangedText | string> {
  const { path } = input;
  const notebook = notebookIn(path, text);
  if (notebook) {
    const done = await editCells(notebook, input, isIntended);
    return typeof done === 'string' ? done : { text: notebook.with(done.sources), encoding, output: () => done.output, summary: done.summary };
  }
  if (!input.target && !input.find_base64) return 'target or find_base64 is required for non-notebook edits';
  const { status, updatedContent, error, replacements, warnings } = await computeSingleEdit(
    text,
    { ...specOf(input), occurrence: input.occurrence ?? (input.replaceAll ? 'all' : undefined) },
    { isIntended },
  );
  if (status !== 'applied' || updatedContent === undefined) return [error ?? `Edit failed (${status}) in ${path}`, ...warnings].join('\n');
  return { text: updatedContent, encoding, output: () => `Updated ${path} (${replacements} replacement${replacements === 1 ? '' : 's'})${listed(warnings)}`, summary: path };
}

/** What a file is to hold after a change, or why it stays as it is. `isKept`: with what is needed to take the change back. */
export async function changeBytes({ tool, input }: FileChange, bytes: Bytes, isIntended: IsIntended, isKept = false): Promise<ChangedFile | string> {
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
    kept: isKept ? keptChange(bytes, after, place) : undefined,
  };
}

export interface RestoredFile {
  readonly bytes: Bytes;
  /** What was changed since then is still in it. */
  readonly isLater: boolean;
  readonly shown?: ToolOutput | undefined;
}

/** What a file is to hold when a change is taken back, or why it stays as it is. Without `now` it is gone. */
export function restoreBytes(path: string, change: ChangeToTakeBack, now: Bytes | undefined): RestoredFile | string {
  const taken = takeBack(change, now);
  if (typeof taken === 'string') {
    const why = taken === 'mixed'
      ? `The changes made to ${path} since that edit touch the same lines`
      : `${path} was changed since that edit, and there is not enough free memory to tell the changes apart`;
    return `${why}, so nothing was undone. Use \`edit\` to change it back by hand.`;
  }
  const { content, isLater } = taken;
  const bytes = 'text' in content ? bytesToSave(path, content.text, content.encoding) : content;
  if (typeof bytes === 'string') return bytes;
  return { bytes, isLater, shown: now && shownChange(path, decodeFileText(now).text, 'text' in content ? content.text : decodeFileText(content).text) };
}
