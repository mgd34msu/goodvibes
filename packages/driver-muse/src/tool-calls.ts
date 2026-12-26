/** The steps Muse takes: what each is about, and what it gave back. */
import { firstChars, type ToolOutput } from '@goodvibes/contracts';
import { record, records, words, type Json } from './fields.ts';

const MAX_LINE_CHARS = 200;
/** Muse serves up to 6 MiB at once. A smaller part always fits into one message. */
const PART_BYTES = 256 * 1024;

const KINDS: ReadonlySet<unknown> = new Set(['toolCall', 'userShell', 'subagent', 'webSearch', 'commandExecution', 'tool']);
const SHELLS: ReadonlySet<string> = new Set(['shell', 'powershell']);
const PLANS: ReadonlySet<string> = new Set(['write_todos', 'update_plan', 'TodoWrite']);
const FAILED: ReadonlySet<unknown> = new Set(['failed', 'rejected', 'timedOut', 'declined', 'error']);
const STOPPED: ReadonlySet<unknown> = new Set(['cancelled', 'interrupted']);

export const isStep = (kind: unknown): boolean => KINDS.has(kind);
/** The list of steps Muse means to take; which of these tools a model gets depends on the model. */
export const isPlan = (toolName: string): boolean => PLANS.has(toolName);

/** The beginning of a text that can be very long. */
const oneLine = (text: string): string => firstChars(firstChars(text.trimStart(), 8 * MAX_LINE_CHARS).replace(/\s+/g, ' ').trim(), MAX_LINE_CHARS);

/** The arguments as the model wrote them, which can be no JSON. */
export function argumentsOf({ args, input }: Json): Json {
  if (typeof args !== 'string') return record(args ?? input);
  try {
    return record(JSON.parse(args));
  } catch {
    return {};
  }
}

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
  // What a helper runs isn't reported by itself.
  const runsCommands = text !== undefined || SHELLS.has(toolName) || knownKind === 'subagent' || knownKind === 'commandExecution';
  return {
    toolName,
    label: oneLine(label),
    ...(runsCommands ? { command: { text, folder: words(args['workdir'], item['cwd']) } } : {}),
  };
}

/** The place of an output of which the step has only the beginning. */
export interface KeptOutput {
  readonly itemId: string;
  readonly outputRef: string;
}

const isCut = (item: Json): boolean => item['truncated'] === true && item['kind'] !== 'subagent';

export function keptOutputOf(item: Json): KeptOutput | undefined {
  const { id, availability } = record(item['outputRef']);
  const itemId = words(item['itemId']);
  const outputRef = words(id);
  if (!isCut(item) || !itemId || !outputRef || (availability !== undefined && availability !== 'available')) return undefined;
  return { itemId, outputRef };
}

export interface ReadOutput {
  readonly text: string;
  readonly isWhole: boolean;
}

/** Reads such an output from its beginning. `ask` sends one `item/readOutput`. */
export async function readKeptOutput(ask: (params: Json) => Promise<unknown>, kept: KeptOutput): Promise<ReadOutput> {
  const parts: string[] = [];
  const read = (isWhole: boolean): ReadOutput => ({ text: parts.join(''), isWhole });
  let offsetBytes = 0;
  for (;;) {
    const part = record(await ask({ ...kept, offsetBytes, lengthBytes: PART_BYTES }).catch(() => undefined));
    const { content, encoding, byteLen, eof } = part;
    if (typeof content !== 'string' || encoding === 'base64') return read(false);
    parts.push(content);
    if (eof === true) return read(true);
    if (typeof byteLen !== 'number' || byteLen <= 0) return read(false);
    offsetBytes += byteLen;
  }
}

export interface MuseStepResult {
  readonly status: 'done' | 'error' | 'cancelled';
  readonly detail?: string | undefined;
  readonly error?: string | undefined;
  readonly output?: ToolOutput | undefined;
}

const NOT_ALL = '… The rest of this output could not be read from Muse. …';

/** What a step that has ended gave back. `read`: its output, when the step has only the beginning. */
export function resultOf(item: Json, read?: ReadOutput): MuseStepResult {
  const { status } = item;
  const state = STOPPED.has(status) ? 'cancelled' : FAILED.has(status) || item['isError'] === true ? 'error' : 'done';
  const result = record(item['result']);
  const shown = [item['visibleOutput'], item['output'], item['detail'], result['text'], result['summary']]
    .find((value): value is string => typeof value === 'string' && value.trim() !== '') ?? '';
  const known = read && read.text.length > shown.length ? read.text : shown;
  const said = isCut(item) && !read?.isWhole && known ? `${known.trimEnd()}\n${NOT_ALL}` : known;
  const reason = words(item['failureReason'], item['error'], record(item['error'])['message']);
  const hits = records(item['results']).flatMap(({ title, url }) => words([title, url].filter(Boolean).join('\n')) ?? []).join('\n\n');
  const text = [said || hits, ...(reason && !said.includes(reason) ? [reason] : [])].filter(Boolean).join('\n');
  const line = oneLine(reason ?? (known || hits));
  return {
    status: state,
    ...(line ? { detail: line } : {}),
    ...(state === 'error' ? { error: line || (status === 'timedOut' ? 'The time for this step ran out.' : 'Muse did not say why.') } : {}),
    ...(text ? { output: { kind: 'text', text } } : {}),
  };
}
