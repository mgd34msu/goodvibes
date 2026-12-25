/**
 * Codex: a file of JSON lines for each thread. A branch and a helper begin with a copy of the thread they
 * come from, and a thread that is put away moves to another folder. Codex says after each request how much
 * the whole thread has used by then, and that number is copied too: it tells which requests are the same.
 */
import { join } from 'node:path';
import type { UsageSpeed } from '@goodvibes/contracts/usage';
import { count, fields, text, time, type Fields, type UsageEntry } from './entry.ts';
import { firstLine, type RecordFile } from './record-files.ts';
import type { LineReader } from './readers.ts';
import type { ThreadLinks, UsageStore } from './store.ts';

const PROGRAM = 'codex';

const KINDS = ['"session_meta"', '"turn_context"', '"token_count"', '"token_usage_record"', '"thread_settings_applied"'];

const SPEEDS: ReadonlyMap<unknown, UsageSpeed> = new Map([['priority', 'fast'], ['fast', 'fast'], ['ultrafast', 'ultrafast']]);

interface Used {
  /** Contains `cached` and `written`. */
  readonly input: number;
  readonly cached: number;
  readonly written: number;
  /** Contains `thinking`. */
  readonly output: number;
  readonly thinking: number;
}

const NOTHING: Used = { input: 0, cached: 0, written: 0, output: 0, thinking: 0 };

interface State {
  id?: string | undefined;
  /** The threads this one began with a copy of. */
  ancestors: readonly string[];
  conversation: string;
  folder?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  speed: UsageSpeed;
  /** What the thread had used by the newest count. */
  total?: Used | undefined;
  /** The copy at the beginning is over. */
  isOwn: boolean;
  /** This version of Codex writes a record for each request, so its counts are left aside. */
  hasRecords: boolean;
  /** The newest request that was taken from a count. */
  counted?: { readonly key: string; readonly used: Used } | undefined;
}

function usedIn(value: Fields | undefined): Used | undefined {
  return value && {
    input: count(value['input_tokens']),
    cached: count(value['cached_input_tokens']),
    written: count(value['cache_write_input_tokens']),
    output: count(value['output_tokens']),
    thinking: count(value['reasoning_output_tokens']),
  };
}

const isSame = (a: Used, b: Used): boolean => a.input === b.input && a.cached === b.cached && a.output === b.output && a.thinking === b.thinking;

function plus(a: Used, b: Used, times: 1 | -1 = 1): Used {
  return {
    input: a.input + times * b.input,
    cached: a.cached + times * b.cached,
    written: a.written + times * b.written,
    output: a.output + times * b.output,
    thinking: a.thinking + times * b.thinking,
  };
}

function countKey(thread: string, total: Used): string {
  return [thread, total.input, total.cached, total.output, total.thinking].join(' ');
}

/** What a line is about, whether it stands by itself or is one of the events. */
function itemIn(line: string): { readonly kind: unknown; readonly at: number | undefined; readonly payload: Fields } {
  const item = fields(JSON.parse(line));
  const payload = fields(item?.['payload']) ?? {};
  return { kind: item?.['type'] === 'event_msg' ? payload['type'] : item?.['type'], at: time(item?.['timestamp']), payload };
}

function threadId(meta: Fields): string | undefined {
  return text(meta['id']) ?? text(meta['session_id']);
}

function linksIn(meta: Fields): ThreadLinks {
  const helper = fields(fields(fields(meta['source'])?.['subagent'])?.['thread_spawn']);
  return { origin: text(meta['forked_from_id']), parent: text(helper?.['parent_thread_id']) };
}

class CodexThread {
  private readonly state: State;
  private held: UsageEntry | undefined;

  constructor(
    saved: string,
    private readonly store: UsageStore,
    private readonly onGap: () => void,
  ) {
    this.state = saved
      ? JSON.parse(saved) as State
      : { ancestors: [], conversation: '', speed: 'standard', isOwn: false, hasRecords: false };
  }

  saved(): string {
    return JSON.stringify(this.state);
  }

  read(line: string): readonly UsageEntry[] {
    const { kind, at, payload } = itemIn(line);
    const { state } = this;
    switch (kind) {
      case 'session_meta': {
        const id = threadId(payload);
        // The ones that follow were copied from the threads before.
        if (state.id !== undefined || id === undefined) return [];
        state.id = id;
        state.ancestors = this.store.ancestors(PROGRAM, id);
        state.isOwn = state.ancestors.length === 0;
        state.conversation = this.store.helpedConversation(PROGRAM, id);
        state.folder = text(payload['cwd']);
        state.provider = text(payload['model_provider']);
        return [];
      }
      case 'turn_context':
        state.model = text(payload['model']) ?? state.model;
        state.folder ??= text(payload['cwd']);
        return [];
      case 'thread_settings_applied': {
        const settings = fields(payload['thread_settings']);
        if (settings && 'service_tier' in settings) state.speed = SPEEDS.get(settings['service_tier']) ?? 'standard';
        return [];
      }
      case 'token_usage_record':
        return this.record(at, text(payload['response_id']), usedIn(fields(payload['usage'])));
      case 'token_count':
        return this.count(at, fields(payload['info']));
      default:
        return [];
    }
  }

  private record(at: number | undefined, id: string | undefined, used: Used | undefined): readonly UsageEntry[] {
    if (!id || !used) throw new Error('A request without an id or its tokens');
    this.state.hasRecords = true;
    const { counted } = this.state;
    this.state.counted = undefined;
    // The first record can come behind the count of the same request, and goes before it.
    const isCounted = counted !== undefined && isSame(counted.used, used);
    const key = isCounted && !this.held ? counted.key : id;
    if (isCounted) this.held = undefined;
    return [...this.release(), this.entry(at, key, used)];
  }

  /** The newest count, which a record could still have replaced. */
  release(): readonly UsageEntry[] {
    const { held } = this;
    this.held = undefined;
    return held ? [held] : [];
  }

  private count(at: number | undefined, info: Fields | undefined): readonly UsageEntry[] {
    const { state } = this;
    const total = usedIn(fields(info?.['total_token_usage']));
    if (state.hasRecords || !info) return [];
    if (!total || state.id === undefined) throw new Error('A count without the sum of its thread');
    const before = state.total;
    if (before && isSame(before, total)) return [];
    state.total = total;
    const startsOver = before !== undefined && (total.input < before.input || total.output < before.output);
    const last = usedIn(fields(info['last_token_usage']));
    const used = last ?? plus(total, before && !startsOver ? before : NOTHING, -1);
    if (used.input === 0 && used.output === 0) return [];
    if (before && last && !isSame(plus(startsOver ? NOTHING : before, last), total)) this.onGap();

    const copyOf = state.isOwn ? undefined : state.ancestors.find((thread) => this.store.hasEntry(PROGRAM, countKey(thread, total)));
    state.isOwn = copyOf === undefined;
    const key = countKey(copyOf ?? state.id, total);
    state.counted = { key, used };
    const request = copyOf === undefined ? this.entry(at, key, used) : undefined;
    const earlier = this.release();
    this.held = request;
    return earlier;
  }

  private entry(at: number | undefined, key: string, used: Used): UsageEntry {
    const { state } = this;
    if (at === undefined) throw new Error('A request without a time');
    return {
      key,
      at,
      model: state.model ?? 'Codex, model not named',
      provider: state.provider,
      conversation: state.conversation,
      folder: state.folder,
      input: Math.max(0, used.input - used.cached - used.written),
      cacheRead: used.cached,
      cacheWrite: used.written,
      cacheWriteLong: 0,
      output: used.output,
      thinking: used.thinking,
      speed: state.speed,
    };
  }
}

const THREAD_IN_NAME = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/iu;

async function headOf(path: string): Promise<Fields | undefined> {
  try {
    const line = await firstLine(path);
    const { kind, payload } = line === undefined ? { kind: undefined, payload: undefined } : itemIn(line);
    return kind === 'session_meta' ? payload : undefined;
  } catch {
    // Reading the file itself tells what is wrong with it.
    return undefined;
  }
}

/** Notes which new threads began as a copy of which, and puts each behind the ones it comes from. */
async function inOrderOfOrigin(files: readonly RecordFile[], known: ReadonlySet<string>, store: UsageStore): Promise<readonly RecordFile[][]> {
  const threads: Array<{ readonly file: RecordFile; readonly id: string | undefined }> = [];
  for (const file of files) {
    const head = known.has(file.path) ? undefined : await headOf(file.path);
    const id = (head && threadId(head)) ?? THREAD_IN_NAME.exec(file.path)?.[1];
    if (head && id) store.linkThread(PROGRAM, id, linksIn(head));
    threads.push({ file, id });
  }
  const levels: RecordFile[][] = [];
  for (const { file, id } of threads) {
    (levels[id ? store.ancestors(PROGRAM, id).length : 0] ??= []).push(file);
  }
  return levels.filter((level) => level !== undefined);
}

export const codexRecords: LineReader = {
  version: 1,
  folders: (root) => [join(root, 'sessions'), join(root, 'archived_sessions')],
  isRecord: (name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zst'),
  inOrder: inOrderOfOrigin,
  parser: (_path, state, store, onGap) => {
    const thread = new CodexThread(state, store, onGap);
    return {
      state: () => thread.saved(),
      release: () => thread.release(),
      read: (line) => (KINDS.some((kind) => line.includes(kind)) ? thread.read(line.toString('utf8')) : []),
    };
  },
};
