/** Claude Code's stored conversations, and the notes Claude wrote in turns that a rewind takes back. */
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { asPlainRecord } from './approval-guard.ts';
import { claudeConfigDir, type ClaudeEnv } from './claude-settings.ts';

type Fields = Readonly<Record<string, unknown>>;

/** What a file held before and after Claude wrote it; `null` when there was none. */
interface NoteWrite {
  readonly path: string;
  readonly before: string | null;
  readonly after: string;
}

interface StoredMessage {
  readonly parent: string | null;
  readonly note: NoteWrite | undefined;
}

export function claudeProjectsDir(env: ClaudeEnv, cwd: string): string {
  return join(claudeConfigDir(env, cwd), 'projects');
}

/** The file of a conversation, in whichever project it is; the newest one when it was moved or copied. */
export async function findClaudeTranscript(projectsDir: string, sessionId: string): Promise<string | undefined> {
  if (!sessionId || basename(sessionId) !== sessionId) return undefined;
  const projects = await readdir(projectsDir).catch((): string[] => []);
  const found = await Promise.all(projects.map(async (project) => {
    const path = join(projectsDir, project, `${sessionId}.jsonl`);
    const at = await stat(path).then((file) => (file.isFile() ? file.mtimeMs : undefined), () => undefined);
    return at === undefined ? undefined : { path, at };
  }));
  return found.filter((file) => file !== undefined).sort((a, b) => b.at - a.at)[0]?.path;
}

/** The full path of a written file that is one of Claude's notes: each project has them in its folder `memory`. */
function notePath(projectsDir: string, written: unknown): string | undefined {
  if (typeof written !== 'string') return undefined;
  const path = resolve(written);
  const way = relative(projectsDir, path).split(sep);
  return way.length > 2 && way[0] !== '..' && way[1] === 'memory' ? path : undefined;
}

/** What a file holds after an edit; undefined when the call was none. */
function edited(before: string, { oldString, newString, replaceAll }: Fields): string | undefined {
  if (typeof oldString !== 'string' || typeof newString !== 'string') return undefined;
  // `$&` and the like in the new text are only text.
  const put = (): string => newString;
  return replaceAll === true ? before.replaceAll(oldString, put) : before.replace(oldString, put);
}

/** What a finished tool call has done to a note, by what Claude Code stored of the call. */
function noteWrite(call: Fields, projectsDir: string): NoteWrite | undefined {
  const path = notePath(projectsDir, call['filePath']);
  const { originalFile: before, content: whole } = call;
  if (path === undefined || (before !== null && typeof before !== 'string')) return undefined;
  const after = typeof whole === 'string' ? whole : before === null ? undefined : edited(before, call);
  return after === undefined ? undefined : { path, before, after };
}

/** The messages of the conversation itself, by id, and the last one of them. */
async function readMessages(transcript: string, projectsDir: string): Promise<{ readonly messages: ReadonlyMap<string, StoredMessage>; readonly newest: string | undefined }> {
  const messages = new Map<string, StoredMessage>();
  let newest: string | undefined;
  for await (const line of createInterface({ input: createReadStream(transcript, 'utf8'), crlfDelay: Infinity })) {
    let entry: Fields | null;
    try {
      entry = asPlainRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry || typeof entry['uuid'] !== 'string' || entry['isSidechain'] === true) continue;
    // A shortened conversation begins anew and names what it goes on from separately.
    const parent = [entry['parentUuid'], entry['logicalParentUuid']].find((id) => typeof id === 'string');
    messages.set(entry['uuid'], { parent: parent ?? null, note: noteWrite(asPlainRecord(entry['toolUseResult']) ?? {}, projectsDir) });
    newest = entry['uuid'];
  }
  return { messages, newest };
}

/** What Claude wrote after `cursorId`, newest first; undefined when the way back to it is not complete. */
function writesSince(
  messages: ReadonlyMap<string, StoredMessage>,
  headId: string | undefined,
  cursorId: string | null,
): readonly NoteWrite[] | undefined {
  const writes: NoteWrite[] = [];
  const seen = new Set<string>();
  for (let at: string | null = headId ?? null; at !== cursorId;) {
    const message: StoredMessage | undefined = at === null || seen.has(at) ? undefined : messages.get(at);
    if (at === null || !message) return undefined;
    seen.add(at);
    if (message.note) writes.push(message.note);
    at = message.parent;
  }
  return writes;
}

/** Without the time in its head: Claude Code puts it there itself, and the conversation does not say which. */
function withoutTime(note: string): string {
  const head = /^---\r?\n[\s\S]*?^---\s*$/mu.exec(note);
  if (head?.index !== 0) return note;
  return head[0].replace(/^[ \t]*modified:.*(?:\r?\n|$)/gmu, '') + note.slice(head[0].length);
}

function isSame(a: string | null, b: string | null): boolean {
  return a === null || b === null ? a === b : withoutTime(a) === withoutTime(b);
}

/** Puts back what the notes held before the removed turns, as long as nobody has changed them since. */
export async function undoRemovedNotes({ env, cwd, sessionId, headId, cursorId }: {
  readonly env: ClaudeEnv;
  readonly cwd: string;
  readonly sessionId: string;
  /** Where the conversation is now; without it, its newest message. */
  readonly headId?: string | undefined;
  /** The last message that stays, or `null` when none does. */
  readonly cursorId: string | null;
}): Promise<void> {
  const projectsDir = claudeProjectsDir(env, cwd);
  const transcript = await findClaudeTranscript(projectsDir, sessionId);
  if (transcript === undefined) return;
  const { messages, newest } = await readMessages(transcript, projectsDir);
  const byNote = new Map<string, NoteWrite[]>();
  for (const write of writesSince(messages, headId ?? newest, cursorId) ?? []) {
    byNote.set(write.path, [...(byNote.get(write.path) ?? []), write]);
  }
  for (const [path, writes] of byNote) await undoWrites(path, writes);
}

async function undoWrites(path: string, [last, ...earlier]: readonly NoteWrite[]): Promise<void> {
  if (!last) return;
  let { before } = last;
  for (const write of earlier) {
    // Something else changed the note in between: what that left is as far back as it goes.
    if (!isSame(write.after, before)) break;
    before = write.before;
  }
  try {
    if (!isSame(await readFile(path, 'utf8'), last.after)) return;
    if (before === null) await unlink(path);
    else await writeFile(path, before);
  } catch {
    // A note that cannot be read or written stays as it is, and the others still go back.
  }
}
