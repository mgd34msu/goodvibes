/** Writes down what is not sent yet while it is being written, so that it is there again when the app ended without a chance to keep it. */
import { readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isProcessRunning, processName } from '@goodvibes/sandbox';
import { readRegularPrivateFile, writePrivateJsonAtomic } from '../private-state-file.ts';
import type { UnansweredMessage } from '../send-message.ts';
import type { ComposerDraft, PasteBlock } from './composer.ts';
import { readPasteBlock } from './draft-images.ts';
import type { EnteredLine } from './entered-lines.ts';
import { readUnanswered } from './work-tree.ts';

export interface UnsentText {
  readonly draft: ComposerDraft;
  /** The messages in it that were sent, and nobody here knows whether they arrived. */
  readonly unanswered: readonly UnansweredMessage[];
}

/** A message that was entered and is not known to be in its conversation. */
export interface EnteredMessage {
  readonly line: EnteredLine;
  readonly sessionId: string;
  readonly draft: ComposerDraft;
  /** It was handed over to be sent. Its line can end before it is there. */
  readonly isQueued?: boolean | undefined;
  readonly unanswered?: UnansweredMessage | undefined;
}

interface OwnSession {
  /** What the app starts with anyway, as `stateOf` gives it. */
  start: string;
  /** Its text as it was kept when the session was left. */
  kept: string;
  /** What the folder of this session holds. Undefined when there is none. */
  written?: string | undefined;
  /** The pastes in that folder, by their tokens. */
  readonly pastes: Map<string, PasteBlock>;
}

const WRITE_EVERY_MS = 250;
const TEXT_FILE = 'text.json';
const LABEL = 'unsent message';

const pasteFile = (token: string): string => `${encodeURIComponent(token)}.json`;
const stateOf = (text: string, unanswered: readonly UnansweredMessage[]): string => JSON.stringify([text, unanswered]);

function readJson(path: string): Record<string, unknown> {
  try {
    return (JSON.parse(readRegularPrivateFile(path) ?? '{}') ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function filesIn(folder: string): readonly string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

function changedAt(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** Each app has a folder of its own for each session, named after its process. */
export class LiveDrafts {
  private readonly sessions = new Map<string, OwnSession>();
  private readonly changed = new Set<string>();
  private last: { readonly sessionId: string; readonly text: string; readonly entered: readonly EnteredMessage[] } =
    { sessionId: '', text: '', entered: [] };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private app: string | undefined;

  /** `unsentOf` says what there is of a session, without what must not be written down. */
  constructor(private readonly folder: string, private readonly unsentOf: (sessionId: string) => UnsentText) {}

  /** To be called after each frame: what changed since the last time is written down a moment later. */
  look(sessionId: string, text: string, entered: readonly EnteredMessage[]): void {
    const before = this.last;
    if (text === before.text && sessionId === before.sessionId && entered === before.entered) return;
    this.last = { sessionId, text, entered };
    this.changed.add(sessionId);
    if (entered !== before.entered) {
      for (const message of [...before.entered, ...entered]) this.changed.add(message.sessionId);
      // It must neither be lost nor come back after it has arrived.
      this.flush();
    } else {
      this.timer ??= setTimeout(() => this.flush(), WRITE_EVERY_MS);
      this.timer.unref?.();
    }
  }

  /** Writes down at once what changed. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const changed = [...this.changed];
    this.changed.clear();
    for (const sessionId of changed) this.update(sessionId);
  }

  /** The app starts with this in the session anyway. `kept` is its text where the app looks for it. */
  keep(sessionId: string, { draft, unanswered }: UnsentText, kept: string): void {
    Object.assign(this.own(sessionId), { start: stateOf(draft.text, unanswered), kept });
    this.changed.delete(sessionId);
    this.update(sessionId);
  }

  /** The session is gone, and what was written in it as well. */
  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.changed.delete(sessionId);
    for (const name of [...this.leftIn(sessionId), this.nameOf(sessionId)]) {
      rmSync(join(this.folder, name), { recursive: true, force: true });
    }
  }

  /**
   * What an app that ended without a word left in a session. While something else was kept there after it, that comes
   * first, and this the next time.
   */
  take(sessionId: string, kept: string): UnsentText | undefined {
    const left = this.leftIn(sessionId).flatMap((name) => {
      const folder = join(this.folder, name);
      const { text, before, unanswered } = readJson(join(folder, TEXT_FILE));
      if (typeof text !== 'string' || (kept && kept !== before)) return [];
      return [{ folder, text, unanswered: readUnanswered(unanswered), at: changedAt(join(folder, TEXT_FILE)) }];
    }).sort((a, b) => b.at - a.at)[0];
    if (!left) return undefined;
    const pasteBlocks = filesIn(left.folder).flatMap((file) => {
      const block = file === TEXT_FILE ? undefined : readPasteBlock(readJson(join(left.folder, file)));
      return block && left.text.includes(block.token) ? [block] : [];
    });
    try {
      renameSync(left.folder, join(this.folder, this.nameOf(sessionId)));
    } catch {
      return undefined;
    }
    const pastes = new Map(pasteBlocks.map((block) => [block.token, block]));
    this.sessions.set(sessionId, { start: stateOf(kept, []), kept, written: '', pastes });
    return { draft: { text: left.text, cursor: left.text.length, pasteBlocks }, unanswered: left.unanswered };
  }

  private own(sessionId: string): OwnSession {
    const own = this.sessions.get(sessionId) ?? { start: stateOf('', []), kept: '', pastes: new Map() };
    this.sessions.set(sessionId, own);
    return own;
  }

  private update(sessionId: string): void {
    try {
      this.write(sessionId, this.unsentOf(sessionId));
    } catch { /* it is still in the input */ }
  }

  private write(sessionId: string, { draft: { text, pasteBlocks }, unanswered }: UnsentText): void {
    const own = this.own(sessionId);
    const folder = join(this.folder, this.nameOf(sessionId));
    if (stateOf(text, unanswered) === own.start) {
      if (own.written === undefined) return;
      rmSync(folder, { recursive: true, force: true });
      own.written = undefined;
      own.pastes.clear();
      return;
    }
    const written = JSON.stringify({ text, before: own.kept, unanswered });
    if (written === own.written) return;
    own.written ??= '';
    for (const block of pasteBlocks) {
      const before = own.pastes.get(block.token);
      if (!text.includes(block.token) || before === block || (before?.content === block.content && before.image === block.image)) continue;
      writePrivateJsonAtomic(join(folder, pasteFile(block.token)), JSON.stringify(block), LABEL);
      own.pastes.set(block.token, block);
    }
    writePrivateJsonAtomic(join(folder, TEXT_FILE), written, LABEL);
    own.written = written;
  }

  /** The folders of this session whose app doesn't run any more. */
  private leftIn(sessionId: string): readonly string[] {
    const start = `${encodeURIComponent(sessionId)}@`;
    return filesIn(this.folder).filter((name) => name.startsWith(start) && !isProcessRunning(name.slice(start.length)));
  }

  private nameOf(sessionId: string): string {
    this.app ??= processName(process.pid) ?? `${process.pid}`;
    return `${encodeURIComponent(sessionId)}@${this.app}`;
  }
}
