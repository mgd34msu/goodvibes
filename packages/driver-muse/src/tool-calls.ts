/** The steps Muse takes: what each is about, and what it gave back. */
import { stat } from 'node:fs/promises';
import { diffOutput, firstChars, MAX_TOOL_OUTPUT_KEPT_CHARS, type ToolOutput } from '@goodvibes/contracts';
import { displayPath } from '@goodvibes/driver-core';
import { record, records, words, type Json } from './fields.ts';

const MAX_LINE_CHARS = 200;
/** Muse serves up to 6 MiB at once. A smaller part always fits into one message. */
const PART_BYTES = 256 * 1024;
/** GoodVibes keeps less than this of an output, without its middle. */
const LONG_BYTES = 4 * MAX_TOOL_OUTPUT_KEPT_CHARS;
const START_BYTES = 150 * 1024;
const END_BYTES = 100 * 1024;

const KINDS: ReadonlySet<unknown> = new Set(['toolCall', 'userShell', 'subagent', 'webSearch', 'commandExecution', 'tool']);
export const SHELLS: ReadonlySet<string> = new Set(['bash', 'shell', 'powershell', 'monitor']);
const PLANS: ReadonlySet<string> = new Set(['write_todos', 'update_plan', 'TodoWrite']);
const FAILED: ReadonlySet<unknown> = new Set(['failed', 'rejected', 'timedOut', 'declined', 'error']);
const STOPPED: ReadonlySet<unknown> = new Set(['cancelled', 'interrupted']);

/** A helper has finished then, although Muse keeps its item open. */
export const isResultReady = ({ controlStatus }: Json): boolean => controlStatus === 'resultReady';

export const isStep = (kind: unknown): boolean => KINDS.has(kind);
/** The list of steps Muse means to take; which of these tools a model gets depends on the model. */
export const isPlan = (toolName: string): boolean => PLANS.has(toolName);

/** The beginning of a text that can be very long. */
const oneLine = (text: string): string => firstChars(firstChars(text.trimStart(), 8 * MAX_LINE_CHARS).replace(/\s+/g, ' ').trim(), MAX_LINE_CHARS);

/** Nothing for a text that is no JSON. */
export function parsed(text: string): Json {
  try {
    return record(JSON.parse(text));
  } catch {
    return {};
  }
}

/** The arguments as the model wrote them, which can be no JSON. */
export const argumentsOf = ({ args, input }: Json): Json => (typeof args === 'string' ? parsed(args) : record(args ?? input));

export interface MuseStep {
  readonly toolName: string;
  readonly label: string;
  /** Set for a step that runs commands; empty when Muse doesn't say which. */
  readonly command?: { readonly text: string | undefined; readonly folder: string | undefined };
}

export function stepOf(item: Json, knownKind: unknown = item['kind']): MuseStep {
  const toolName = words(item['toolName'], item['tool'], item['name']) ?? (knownKind === 'userShell' ? 'shell' : String(knownKind));
  const args = argumentsOf(item);
  const text = words(item['commandText'], SHELLS.has(toolName) ? args['command'] : undefined);
  const about = words(args['path'], args['pattern'], args['url'], args['query'], item['query'], item['url'], args['description'], args['name']);
  const label = words(item['displayLabel'], item['bashTitle'], item['label'], item['title'])
    ?? (text !== undefined ? words(args['description']) ?? text : undefined)
    ?? words(item['spawnDescription'], item['objective'])
    ?? (about ? `${toolName} ${about}` : undefined)
    ?? words(item['summary'], item['fallbackText'])
    ?? `Muse ${toolName}`;
  // What a helper runs isn't reported by itself. A monitor can listen to an address instead of running a command.
  const runsCommands = text !== undefined || (SHELLS.has(toolName) && args['ws'] === undefined)
    || knownKind === 'subagent' || knownKind === 'commandExecution';
  return {
    toolName,
    label: oneLine(label),
    ...(runsCommands ? { command: { text, folder: words(args['workdir'], item['cwd']) } } : {}),
  };
}

/** Where Muse keeps what a step or a message doesn't show: all of it when it is long, and the changes made to files. */
export interface Kept {
  readonly itemId: string;
  readonly text: string | undefined;
  /** How long an output is. Of a very long one, only its beginning and its end are read. */
  readonly bytes: number | undefined;
  /** Set for a monitor: Muse serves no more of its output than there was when it began. */
  readonly file: string | undefined;
  readonly changes: string | undefined;
}

function kept(ref: unknown): string | undefined {
  const { id, availability } = record(ref);
  return availability === undefined || availability === 'available' ? words(id) : undefined;
}

export function keptOf(item: Json): Kept | undefined {
  const itemId = words(item['itemId']);
  const text = kept(item['outputRef']);
  const changes = kept(item['patchRef']);
  const { byteLen, kind, path } = record(item['outputRef']);
  const bytes = isStep(item['kind']) && typeof byteLen === 'number' ? byteLen : undefined;
  const file = kind === 'monitor-stdout' ? words(path) : undefined;
  return itemId && (text || changes) ? { itemId, text, bytes, file, changes } : undefined;
}

export interface ReadText {
  readonly text: string;
  readonly isWhole: boolean;
}

/** What was read there. */
export interface KeptRead {
  readonly text?: ReadText | undefined;
  readonly changes?: ToolOutput | undefined;
}

/** Sends one `item/readOutput`. */
type Ask = (params: Json) => Promise<unknown>;

export async function readKept(ask: Ask, { itemId, text, bytes = 0, file, changes }: Kept, cwd: string): Promise<KeptRead> {
  const inFile = file ? await stat(file).then(({ size }) => size, () => 0) : 0;
  const [askText, length] = file && inFile > 0 ? [partOf(Bun.file(file)), inFile] : [ask, bytes];
  const [whole, patch] = await Promise.all([
    text ? (length > LONG_BYTES ? readEnds(askText, { itemId, outputRef: text }, length) : readText(askText, { itemId, outputRef: text })) : undefined,
    changes ? readText(ask, { itemId, outputRef: changes }) : undefined,
  ]);
  return { text: whole, changes: patch?.isWhole ? changesIn(patch.text, cwd) : undefined };
}

/** Answers like `item/readOutput`, from the file itself. */
const partOf = (file: Blob): Ask => async ({ offsetBytes, lengthBytes }) => {
  const from = Number(offsetBytes);
  const content = Buffer.from(await file.slice(from, from + Number(lengthBytes)).arrayBuffer());
  return { content: content.toString('base64'), encoding: 'base64', byteLen: content.length, eof: from + content.length >= file.size };
};

async function readText(ask: Ask, place: Json, from = 0, to = Number.POSITIVE_INFINITY): Promise<ReadText> {
  const parts: string[] = [];
  // What a command wrote comes as bytes, and a character can lie in two parts.
  const decoder = new TextDecoder();
  const read = (isWhole: boolean): ReadText => ({ text: parts.join('') + decoder.decode(), isWhole });
  let offsetBytes = from;
  while (offsetBytes < to) {
    const part = record(await ask({ ...place, offsetBytes, lengthBytes: Math.min(PART_BYTES, to - offsetBytes) }).catch(() => undefined));
    const { content, encoding, byteLen, eof } = part;
    if (typeof content !== 'string') return read(false);
    parts.push(encoding === 'base64' ? decoder.decode(Buffer.from(content, 'base64'), { stream: true }) : content);
    if (eof === true) return read(true);
    if (typeof byteLen !== 'number' || byteLen <= 0) return read(false);
    offsetBytes += byteLen;
  }
  return read(true);
}

async function readEnds(ask: Ask, place: Json, bytes: number): Promise<ReadText> {
  const start = await readText(ask, place, 0, START_BYTES);
  let end: ReadText | undefined;
  // Muse reads a text only from where a character begins, which can be up to three bytes on.
  for (let from = bytes - END_BYTES; !end?.text && from <= bytes - END_BYTES + 3; from += 1) end = await readText(ask, place, from);
  if (!start.isWhole || !end?.isWhole) return { text: start.text, isWhole: false };
  const left = (bytes - START_BYTES - END_BYTES).toLocaleString('en-US');
  return { text: `${start.text.replace(/\uFFFD+$/, '')}\n… ${left} bytes not kept …\n${end.text.replace(/^\uFFFD+/, '')}`, isWhole: true };
}

/** Muse keeps the changes as files with their hunks, each with its lines as in a diff. */
function changesIn(text: string, cwd: string): ToolOutput | undefined {
  return diffOutput(records(parsed(text)['files']).map(({ path, hunks }) => ({
    path: displayPath(words(path) ?? '', cwd),
    hunks: records(hunks).map(({ oldStart, oldLines, newStart, newLines, lines }) => (
      `@@ -${String(oldStart)},${String(oldLines)} +${String(newStart)},${String(newLines)} @@\n${(Array.isArray(lines) ? lines : []).join('\n')}`
    )).join('\n'),
  })));
}

const isCut = (item: Json): boolean => item['kind'] !== 'subagent' && (item['truncated'] === true || item['outputRef'] !== undefined);

const known = (shown: string, read: ReadText | undefined): string =>
  read && (read.isWhole || read.text.length > shown.length) ? read.text : shown;

/** The text of a message. `read`: what was read of it, when the item has only its beginning. */
export function messageIn(item: Json, shown: string, read?: ReadText): string {
  const text = known(shown, read);
  return isCut(item) && !read?.isWhole ? `${text}\n\nMuse cut this message off here.` : text;
}

export interface MuseStepResult {
  readonly status: 'done' | 'error' | 'cancelled';
  readonly detail?: string | undefined;
  readonly error?: string | undefined;
  readonly output?: ToolOutput | undefined;
}

const NOT_ALL = '… The rest of this output could not be read from Muse. …';

/** A shell gives back a report as JSON, with what the command wrote in it. */
function shellReport(text: string): Json | undefined {
  const report = text.startsWith('{"chunk_id"') ? parsed(text) : {};
  return typeof report['output'] === 'string' ? report : undefined;
}

/** What a step that has ended gave back. */
export function resultOf(item: Json, read: KeptRead = {}): MuseStepResult {
  const { status } = item;
  const state = STOPPED.has(status) ? 'cancelled' : FAILED.has(status) || item['isError'] === true ? 'error' : 'done';
  const result = record(item['result']);
  const given = [item['visibleOutput'], item['output'], item['detail'], result['text'], result['summary']]
    .find((value): value is string => typeof value === 'string' && value.trim() !== '') ?? '';
  const report = shellReport(given);
  const text = known(report ? String(report['output']) : given, read.text);
  const said = isCut(item) && !read.text?.isWhole && text ? `${text.trimEnd()}\n${NOT_ALL}` : text;
  const reason = words(
    item['failureReason'], item['error'], record(item['error'])['message'], state === 'error' ? report?.['terminal_reason'] : undefined,
  );
  const hits = records(item['results']).flatMap(({ title, url }) => words([title, url].filter(Boolean).join('\n')) ?? []).join('\n\n');
  const shown = [said || hits, ...(reason && !said.includes(reason) ? [reason] : [])].filter(Boolean).join('\n');
  const line = oneLine(reason ?? (text || hits));
  const output: ToolOutput | undefined = read.changes ?? (shown ? { kind: 'text', text: shown } : undefined);
  return {
    status: state,
    ...(line ? { detail: line } : {}),
    ...(state === 'error' ? { error: line || (status === 'timedOut' ? 'The time for this step ran out.' : 'Muse did not say why.') } : {}),
    ...(output ? { output } : {}),
  };
}

export const ENDED_WITH_MUSE = 'Ended together with Muse';

/** What became of a step that still ran when Muse was ended, by what Muse has kept of it. */
export async function resultOfLeft(ask: Ask, item: Json | undefined, cwd: string): Promise<MuseStepResult> {
  if (!item) return { status: 'cancelled', detail: ENDED_WITH_MUSE };
  const { status, reason } = item;
  const kept = keptOf(item);
  const read = kept ? await readKept(ask, kept, cwd) : {};
  // Muse notes that it was cut off itself only once it opens the conversation again.
  const hasEnded = isResultReady(item) || (status !== 'inProgress' && !STOPPED.has(status) && reason !== 'crash_inferred');
  if (hasEnded) return resultOf(item, read);
  const { output } = resultOf({ ...item, status: 'cancelled', failureReason: undefined, error: undefined }, read);
  return { status: 'cancelled', detail: ENDED_WITH_MUSE, output };
}
