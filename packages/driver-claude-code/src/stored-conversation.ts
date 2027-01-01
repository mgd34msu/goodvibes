/** Reads the conversations Claude Code has stored, in the thread of `history-worker-entry.ts`. Starts no program. */
import { readFile } from 'node:fs/promises';
import { basename, dirname, relative, sep } from 'node:path';
import { getSessionInfo, getSessionMessages, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { titleFrom } from '@goodvibes/contracts';
import {
  describeTaskList,
  readTaskList,
  storedAttachment,
  StoredMessages,
  titleByRequest,
  type AddedMessages,
  type KnownPosition,
  type SentFile,
  type StoredConversation,
  type StoredConversationPage,
} from '@goodvibes/driver-core';
import { asPlainRecord, plainRecords } from './approval-guard.ts';
import { claudeProjectsDir, findClaudeTranscript } from './memory-notes.ts';
import { isClaudeTaskTool, noteTaskCall, type ClaudeTasks } from './task-list.ts';
import { claudeToolLabel, claudeToolOutput } from './tool-display.ts';

type Fields = Readonly<Record<string, unknown>>;

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

// --- The list ----------------------------------------------------------------------------------------

const isWithin = (folder: string, path: string): boolean => {
  const way = relative(folder, path);
  return way === '' || (way !== '..' && !way.startsWith(`..${sep}`));
};

export async function listClaudeConversations(
  options: { readonly cwd?: string | undefined; readonly offset: number; readonly limit: number },
): Promise<StoredConversationPage> {
  const { cwd, offset, limit } = options;
  const sessions = await listSessions({
    ...(cwd ? { dir: cwd } : {}),
    limit,
    offset,
    // Finding the other working trees would start git; each is a folder of its own here.
    includeWorktrees: false,
    includeProgrammatic: true,
  });
  return {
    conversations: sessions.flatMap(({ sessionId, customTitle, summary, cwd: at, lastModified }) => {
      // Claude Code can have moved to a folder below while it worked.
      const folder = cwd && (!at || isWithin(cwd, at)) ? cwd : at;
      return folder ? [{ id: sessionId, title: titleOf(customTitle, summary), cwd: folder, lastUsedAt: lastModified }] : [];
    }),
    ...(sessions.length >= limit ? { cursor: String(offset + sessions.length) } : {}),
  };
}

/** The first request can begin with what a program put in front of it, which is no title. */
function titleOf(customTitle: string | undefined, summary: string | undefined): string {
  if (customTitle !== undefined) return titleFrom(customTitle);
  return summary === undefined || summary.trimStart().startsWith('<') ? '' : titleByRequest(summary);
}

// --- One conversation ----------------------------------------------------------------------------------

interface Transcript {
  /** What the SDK puts the messages in order by. */
  readonly entries: readonly TranscriptEntry[];
  /** What each tool call gave back in Claude Code's own form, by the message that has it. */
  readonly results: ReadonlyMap<string, unknown>;
  readonly folders: ReadonlySet<string>;
}

interface TranscriptEntry {
  readonly type: string;
  readonly uuid?: string;
  readonly timestamp?: string;
  readonly [key: string]: unknown;
}

const NEW_LINE = 10;
const MESSAGE_ENTRIES: ReadonlySet<string> = new Set(['user', 'assistant', 'system', 'attachment']);

function readTranscript(file: Buffer): Transcript {
  const entries: TranscriptEntry[] = [];
  const results = new Map<string, unknown>();
  const folders = new Set<string>();
  for (let start = 0; start < file.length;) {
    const next = file.indexOf(NEW_LINE, start);
    const end = next < 0 ? file.length : next;
    let entry: Fields | null = null;
    try {
      entry = asPlainRecord(JSON.parse(file.toString('utf8', start, end)));
    } catch {
      // Claude Code may just be writing the last line.
    }
    start = end + 1;
    const type = entry?.['type'];
    if (!entry || typeof type !== 'string') continue;
    if (type === 'progress') {
      const { uuid, parentUuid, sessionId, timestamp, isSidechain } = entry;
      entries.push({ type, parentUuid, sessionId, isSidechain, ...(typeof uuid === 'string' ? { uuid } : {}), ...(typeof timestamp === 'string' ? { timestamp } : {}) });
      continue;
    }
    if (type !== 'queue-operation' && !MESSAGE_ENTRIES.has(type)) continue;
    if (typeof entry['cwd'] === 'string') folders.add(entry['cwd']);
    const { toolUseResult, ...rest } = entry;
    const result = asPlainRecord(toolUseResult);
    if (result && typeof entry['uuid'] === 'string') {
      // The whole file as it was before an edit is nothing that is shown.
      const { originalFile: _before, ...shown } = result;
      results.set(entry['uuid'], shown);
    }
    entries.push({ ...rest, type });
  }
  return { entries, results, folders };
}

/** The folder Claude Code finds the conversation in again: the one its file is kept for. */
function folderOf(transcript: string, folders: ReadonlySet<string>): string | undefined {
  const kept = basename(dirname(transcript));
  return [...folders].find((folder) => folder.replace(/[^a-zA-Z0-9]/g, '-') === kept) ?? [...folders][0];
}

/**
 * The messages of a conversation, oldest first. The SDK answers those since Claude Code last
 * shortened it; the ones before are asked for as the conversation was then.
 */
async function wholeConversation(sessionId: string, { entries }: Transcript): Promise<readonly Fields[]> {
  const places = new Map<string, number>();
  entries.forEach(({ uuid }, i) => { if (uuid) places.set(uuid, i); });
  const parts: Array<readonly Fields[]> = [];
  for (let end = entries.length; end > 0;) {
    const known = entries.slice(0, end);
    const messages = plainRecords(await getSessionMessages(sessionId, {
      sessionStore: { append: async () => {}, load: async () => [...known] },
    }));
    if (messages.length === 0) break;
    parts.unshift(messages);
    const before = lastBeforeShortening(entries, places, messages[0]!);
    if (before === undefined || before + 1 >= end) break;
    end = before + 1;
  }
  const seen = new Set<unknown>();
  // What Claude Code kept word for word when it shortened the conversation is in both parts.
  return parts.flat().filter(({ uuid }) => !seen.has(uuid) && seen.add(uuid));
}

/** Where the conversation ended before it was shortened to what `first` begins with. */
function lastBeforeShortening(
  entries: readonly TranscriptEntry[],
  places: ReadonlyMap<string, number>,
  first: Fields,
): number | undefined {
  const at = (id: unknown): TranscriptEntry | undefined => (typeof id === 'string' ? entries[places.get(id) ?? -1] : undefined);
  const visited = new Set<TranscriptEntry>();
  let entry = at(first['uuid']);
  while (entry && !visited.has(entry)) {
    visited.add(entry);
    if (entry.type === 'system' && entry['subtype'] === 'compact_boundary') {
      const last = entry['logicalParentUuid'];
      return typeof last === 'string' ? places.get(last) : undefined;
    }
    entry = at(entry['parentUuid']);
  }
  return undefined;
}

async function transcriptOf(sessionId: string, cwd: string): Promise<string> {
  const path = await findClaudeTranscript(claudeProjectsDir(process.env, cwd), sessionId);
  if (!path) throw new Error('Claude Code no longer has this conversation.');
  return path;
}

export async function readClaudeConversation(sessionId: string, cwd: string): Promise<StoredConversation> {
  const path = await transcriptOf(sessionId, cwd);
  const transcript = readTranscript(await readFile(path));
  const folder = folderOf(path, transcript.folders) ?? cwd;
  const info = await getSessionInfo(sessionId, { dir: folder });
  const messages = await wholeConversation(sessionId, transcript);
  const newest = messages.at(-1);
  return putTogether(messages, transcript.results, folder)
    .finish({ title: titleOf(info?.customTitle, info?.summary), cwd: folder, end: newest && positionOf(newest) });
}

/** Messages Claude Code or another program sent in the name of the user. */
const OWN_WRITERS: ReadonlySet<unknown> = new Set(['peer', 'task-notification', 'coordinator', 'observer', 'observer-activity', 'auto-continuation']);
const INTERRUPTED = /^\[Request interrupted by user(?: for tool use)?\]$/;
const TOOL_REFUSAL = "The user doesn't want to proceed with this tool use.";
const NO_ANSWER = 'No response requested.';

export function putTogether(messages: readonly Fields[], results: ReadonlyMap<string, unknown>, cwd: string, maxChars?: number): StoredMessages {
  const said = new StoredMessages(maxChars);
  const tasks: ClaudeTasks = new Map();
  const taskCalls = new Map<string, { readonly name: string; readonly input: unknown }>();
  let plan = 0;

  const showTasks = (entries: unknown, at: number | undefined): void => {
    const list = describeTaskList(readTaskList(entries) ?? []);
    if (!list) return;
    const callId = `plan-${plan}`;
    said.call({ callId, ...list.call }, at);
    said.result(callId, { status: 'done', ...list.result }, undefined);
  };

  for (const entry of messages) {
    const message = asPlainRecord(entry['message']);
    const at = typeof entry['timestamp'] === 'string' ? Date.parse(entry['timestamp']) : undefined;
    if (!message || isAside(entry)) continue;
    const blocks = blocksOf(entry);

    if (entry['type'] === 'assistant') {
      const model = text(message['model']);
      if (model === '<synthetic>') {
        const words = blocks.map((block) => text(block['text']) ?? '').join('\n').trim();
        if (words && words !== NO_ANSWER) said.failed(words, at);
        continue;
      }
      said.use(model);
      for (const block of blocks) {
        if (block['type'] === 'text') said.text(String(block['text'] ?? ''), at);
        if (block['type'] === 'thinking') said.thinking(String(block['thinking'] ?? ''), at);
        const callId = block['id'];
        if (block['type'] !== 'tool_use' || typeof callId !== 'string') continue;
        const name = text(block['name']) ?? 'tool';
        const input = block['input'];
        if (isClaudeTaskTool(name)) {
          taskCalls.set(callId, { name, input });
          if (name === 'TodoWrite') showTasks(asPlainRecord(input)?.['todos'], at);
        } else {
          said.call({ callId, toolName: name, label: claudeToolLabel(name, input, cwd) ?? `Claude running ${name}` }, at);
        }
      }
      // Claude cannot go back to one that is only thinking.
      if (blocks.some(({ type }) => type === 'text' || type === 'tool_use')) said.endsAt(String(entry['uuid']));
      continue;
    }

    if (entry['type'] !== 'user') continue;
    const answers = blocks.filter((block) => block['type'] === 'tool_result');
    const structured = answers.length === 1 ? results.get(String(entry['uuid'])) : undefined;
    for (const answer of answers) {
      const callId = String(answer['tool_use_id']);
      const words = typeof answer['content'] === 'string'
        ? answer['content']
        : plainRecords(answer['content']).map((part) => text(part['text'])).filter(Boolean).join('\n');
      const isError = answer['is_error'] === true;
      const taskCall = taskCalls.get(callId);
      if (taskCall) {
        if (!isError && noteTaskCall(tasks, taskCall.name, taskCall.input, structured ?? words)) showTasks([...tasks.values()], at);
        continue;
      }
      const status = !isError ? 'done' : words.startsWith(TOOL_REFUSAL) ? 'cancelled' : 'error';
      said.result(callId, {
        status,
        detail: words,
        error: status === 'error' ? words || 'Tool error' : undefined,
        output: claudeToolOutput(structured, words || undefined, cwd),
      }, at);
    }
    if (answers.length > 0) said.endsAt(String(entry['uuid']));

    const { typed, attached, isStop } = fromUser(entry);
    if (isStop) said.stopped();
    if (typed || attached.length > 0) {
      plan += 1;
      said.user(typed, at, attached, String(entry['uuid']));
    }
  }
  return said;
}

const blocksOf = (entry: Fields): readonly Fields[] => {
  const content = asPlainRecord(entry['message'])?.['content'];
  return typeof content === 'string' ? [{ type: 'text', text: content }] : plainRecords(content);
};

const isAside = (entry: Fields): boolean => entry['is_meta'] === true || entry['isCompactSummary'] === true;

/** What the user wrote and attached in an entry of type `user`, which can also come from Claude Code. */
function fromUser(entry: Fields): { readonly typed: string; readonly attached: readonly SentFile[]; readonly isStop: boolean } {
  if (OWN_WRITERS.has(asPlainRecord(entry['origin'])?.['kind'])) return { typed: '', attached: [], isStop: false };
  const blocks = blocksOf(entry);
  const texts = blocks.flatMap((block) => (block['type'] === 'text' ? [String(block['text'] ?? '')] : []));
  const isMark = (words: string): boolean => INTERRUPTED.test(words.trim());
  return {
    typed: texts.filter((words) => !isMark(words)).map(asTyped).filter(Boolean).join('\n\n'),
    attached: blocks.flatMap((block, i) => attachmentIn(block, `${String(entry['uuid'])}-${i}`) ?? []),
    isStop: texts.some(isMark),
  };
}

// --- What the user added in a terminal -------------------------------------------------------------------

/** What to read of a conversation of GoodVibes. */
export interface ClaudeAdditionsQuestion {
  readonly sessionId: string;
  readonly cwd: string;
  readonly known: KnownPosition;
  /** Messages of the user that GoodVibes sent. */
  readonly ours: readonly string[];
}

const timeOf = (entry: Fields): number => (typeof entry['timestamp'] === 'string' ? Date.parse(entry['timestamp']) : 0) || 0;
const positionOf = (entry: Fields): KnownPosition => ({ lastId: String(entry['uuid']), at: timeOf(entry) });

/** Claude Code does not mark the end of a reply: it has something left to do after a request, a call and what that gave back. */
function isAtWork(entry: Fields): boolean {
  if (isAside(entry)) return false;
  const last = blocksOf(entry).at(-1)?.['type'];
  if (entry['type'] === 'assistant') return last === 'tool_use' || last === 'thinking' || last === 'redacted_thinking';
  const { typed, attached, isStop } = fromUser(entry);
  return !isStop && (typed !== '' || attached.length > 0 || last === 'tool_result');
}

export async function readClaudeAdditions({ sessionId, cwd, known, ours }: ClaudeAdditionsQuestion): Promise<AddedMessages> {
  const transcript = readTranscript(await readFile(await transcriptOf(sessionId, cwd)));
  const all = (await wholeConversation(sessionId, transcript)).filter((entry) => !isAside(entry));
  const from = known.lastId === undefined ? -1 : all.findLastIndex(({ uuid }) => uuid === known.lastId);
  // In the terminal the user can have gone back to before that message.
  const newer = from >= 0 ? all.slice(from + 1) : all.filter((entry) => timeOf(entry) > known.at);
  const isOurs = new Set(ours);
  let isAdded = false;
  const requests: Fields[] = [];
  const added = newer.filter((entry) => {
    const { typed, attached } = entry['type'] === 'user' ? fromUser(entry) : { typed: '', attached: [] };
    if (typed || attached.length > 0) {
      isAdded = !isOurs.has(String(entry['uuid']));
      if (isAdded) requests.push(entry);
    }
    return isAdded;
  });
  // What was left out for its size here would never be seen.
  const { messages } = putTogether(added, transcript.results, cwd, Number.POSITIVE_INFINITY).finish({ cwd });
  const last = newer.at(-1);
  const open = last && last === added.at(-1) && isAtWork(last) ? requests.at(-1) : undefined;
  const newest = open ? all[all.indexOf(open) - 1] : last;
  return { messages, unfinished: open ? [String(open['uuid'])] : [], position: newest ? positionOf(newest) : known };
}

/** What Claude Code puts before or behind the words of the user, or writes itself as if the user had written them. */
const ADDED = 'system-reminder|task-notification|local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr'
  + '|user-prompt-submit-hook|ide_opened_file|ide_selection|ide_diagnostics|new-diagnostics|command-contents';
const ADDED_BEFORE = new RegExp(`^\\s*<(${ADDED})(?:\\s[^>]*)?>[\\s\\S]*?</\\1>`);
const ADDED_BEHIND = new RegExp(`<(${ADDED})(?:\\s[^>]*)?>(?:(?!</?\\1[\\s>])[\\s\\S])*</\\1>\\s*$`);

/** A message as the user typed it, a command included; empty when he typed none of it. */
export function asTyped(message: string): string {
  let words = message;
  for (let before = ''; before !== words;) {
    before = words;
    words = words.replace(ADDED_BEFORE, '').replace(ADDED_BEHIND, '');
  }
  words = words.trim();
  const command = /^(?:<command-message>[\s\S]*?<\/command-message>\s*)?<command-name>([\s\S]*?)<\/command-name>/.exec(words)?.[1]?.trim();
  if (command) {
    const given = /<command-args>([\s\S]*?)<\/command-args>/.exec(words)?.[1]?.trim();
    return `${command.startsWith('/') ? command : `/${command}`}${given ? ` ${given}` : ''}`;
  }
  const shell = /^<bash-input>([\s\S]*?)<\/bash-input>$/.exec(words)?.[1]?.trim();
  return shell ? `!${shell}` : words;
}

function attachmentIn(block: Fields, id: string): SentFile | undefined {
  if (block['type'] !== 'image' && block['type'] !== 'document') return undefined;
  const source = asPlainRecord(block['source']);
  const [mimeType = '', data = ''] = source?.['type'] === 'base64' ? [text(source['media_type']), text(source['data'])] : [];
  const kind = block['type'] === 'image' ? 'picture' : 'document';
  return storedAttachment(id, text(block['title']) ?? (mimeType ? `${kind}.${mimeType.split('/')[1] ?? 'bin'}` : kind), mimeType, data);
}
