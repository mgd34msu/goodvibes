/** Writes down what is not sent yet while it is being written, so that it is there again when the app ended without a chance to keep it. */
import { readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { KeptOfChat } from '@goodvibes/client-runtime';
import { isProcessRunning, processName } from '@goodvibes/sandbox';
import {
  ensurePrivateStateDir, readRegularPrivateFile, writePrivateJsonAtomic, writePrivateTextAside, writePrivateTextAtomic,
} from '../private-state-file.ts';
import type { UnansweredMessage } from '../send-message.ts';
import { isSamePaste, tokensIn, type ComposerDraft, type PasteBlock } from './composer.ts';
import { readImageBlock } from './draft-images.ts';
import type { EnteredLine } from './entered-lines.ts';
import { readUnanswered } from './work-tree.ts';

export interface UnsentText {
  readonly draft: ComposerDraft;
  /** The messages in it that were sent, and nobody here knows whether they arrived. A paste stands in them as its token in the draft. */
  readonly unanswered: readonly UnansweredMessage[];
  /** The service whose session it was written in, where that is known. */
  readonly service: string | undefined;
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

/** A paste that is written beside the work, and where it is once it is complete. */
interface Aside {
  path?: string;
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
  /** By their texts. */
  readonly aside: Map<string, Aside>;
}

const WRITE_EVERY_MS = 250;
/** A longer paste is written beside the work. Of this one nobody notices anything. */
const AT_ONCE_CHARS = 100_000;
const TEXT_FILE = 'text.json';
const LABEL = 'unsent message';

const pasteFile = (token: string): string => `${encodeURIComponent(token)}.txt`;
const imageFile = (token: string): string => `${encodeURIComponent(token)}.json`;
const stateOf = (text: string, unanswered: readonly UnansweredMessage[]): string => JSON.stringify([text, unanswered]);
const NOTHING = stateOf('', []);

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

function readPaste(folder: string, token: string): PasteBlock | undefined {
  const content = readRegularPrivateFile(join(folder, pasteFile(token)));
  return content === null ? readImageBlock(readJson(join(folder, imageFile(token)))) : { token, content };
}

/** Each app has a folder of its own for each session, named after its process. */
export class LiveDrafts {
  private readonly sessions = new Map<string, OwnSession>();
  private readonly changed = new Set<string>();
  private last: { readonly sessionId: string; readonly text: string; readonly entered: readonly EnteredMessage[] } =
    { sessionId: '', text: '', entered: [] };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private app: string | undefined;
  private isEnding = false;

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

  /** Writes down what changed. From now on nothing is written beside the work, where the end of the app would cut it off. */
  end(): void {
    this.isEnding = true;
    for (const [sessionId, { aside }] of this.sessions) if (aside.size > 0) this.changed.add(sessionId);
    this.flush();
  }

  /** `kept` is the text that the app starts with in the session anyway. Undefined when it is only here. */
  keep(sessionId: string, { draft, unanswered }: UnsentText, kept: string | undefined): void {
    Object.assign(this.own(sessionId), { start: kept === undefined ? NOTHING : stateOf(draft.text, unanswered), kept: kept ?? '' });
    this.changed.delete(sessionId);
    this.update(sessionId);
  }

  /** What there is, from this app or another one. */
  kept(): readonly KeptOfChat[] {
    return filesIn(this.folder).map((name) => ({ sessionId: decodeURIComponent(name.slice(0, name.lastIndexOf('@'))), service: this.serviceOf(name) }));
  }

  /** The session is gone, and what was written in it as well. */
  forget({ sessionId, service }: KeptOfChat): void {
    const own = this.nameOf(sessionId);
    for (const name of [...this.leftIn(sessionId), own]) {
      if (this.serviceOf(name) !== service) continue;
      rmSync(join(this.folder, name), { recursive: true, force: true });
      if (name !== own) continue;
      this.sessions.delete(sessionId);
      this.changed.delete(sessionId);
    }
  }

  private serviceOf(name: string): string | undefined {
    const { service } = readJson(join(this.folder, name, TEXT_FILE));
    return typeof service === 'string' ? service : undefined;
  }

  /**
   * What an app that has ended left in a session. While something else was kept there after it, that comes first, and this
   * the next time.
   */
  take(sessionId: string, kept: string): UnsentText | undefined {
    const left = this.leftIn(sessionId).flatMap((name) => {
      const file = join(this.folder, name, TEXT_FILE);
      const { text, before, unanswered } = readJson(file);
      // The app ended while it wrote there for the first time.
      if (typeof text !== 'string') rmSync(join(this.folder, name), { recursive: true, force: true });
      if (typeof text !== 'string' || (kept && kept !== before)) return [];
      return [{ name, text, unanswered: readUnanswered(unanswered), service: this.serviceOf(name), at: changedAt(file) }];
    }).sort((a, b) => b.at - a.at)[0];
    if (!left) return undefined;
    const folder = join(this.folder, this.nameOf(sessionId));
    try {
      renameSync(join(this.folder, left.name), folder);
    } catch {
      return undefined;
    }
    const tokens = tokensIn(left.text);
    const pasteBlocks = tokens.flatMap((token) => readPaste(folder, token) ?? []);
    // Pastes that were deleted again, and one that was cut off.
    const known = new Set([TEXT_FILE, ...tokens.flatMap((token) => [pasteFile(token), imageFile(token)])]);
    for (const file of filesIn(folder)) if (!known.has(file)) rmSync(join(folder, file), { force: true });
    const pastes = new Map(pasteBlocks.map((block) => [block.token, block]));
    this.sessions.set(sessionId, { start: stateOf(kept, []), kept, written: '', pastes, aside: new Map() });
    return { draft: { text: left.text, cursor: left.text.length, pasteBlocks }, unanswered: left.unanswered, service: left.service };
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const changed = [...this.changed];
    this.changed.clear();
    for (const sessionId of changed) this.update(sessionId);
  }

  private own(sessionId: string): OwnSession {
    const own = this.sessions.get(sessionId) ?? { start: NOTHING, kept: '', pastes: new Map(), aside: new Map() };
    this.sessions.set(sessionId, own);
    return own;
  }

  private update(sessionId: string): void {
    try {
      this.write(sessionId, this.unsentOf(sessionId));
    } catch { /* it is still in the input */ }
  }

  private write(sessionId: string, { draft: { text, pasteBlocks }, unanswered, service }: UnsentText): void {
    const own = this.own(sessionId);
    const folder = join(this.folder, this.nameOf(sessionId));
    if (stateOf(text, unanswered) === own.start) {
      if (own.written === undefined) return;
      rmSync(folder, { recursive: true, force: true });
      own.written = undefined;
      own.pastes.clear();
      own.aside.clear();
      return;
    }
    const missing = pasteBlocks.filter((block) => {
      const before = own.pastes.get(block.token);
      return text.includes(block.token) && !(before && isSamePaste(before, block));
    });
    const texts = missing.flatMap((block) => block.image || block.earlier ? [] : [block.content]);
    for (const [content, { path }] of own.aside) {
      if (!path || texts.includes(content)) continue;
      own.aside.delete(content);
      rmSync(path, { force: true });
    }
    const written = JSON.stringify({ text, before: own.kept, unanswered, service });
    if (written === own.written) return;
    own.written ??= '';
    const long = this.isEnding ? [] : texts.filter((content) => content.length > AT_ONCE_CHARS && !own.aside.get(content)?.path);
    for (const content of long) if (!own.aside.has(content)) void this.writeAside(sessionId, own, content);
    // Its token means nothing without it. This goes on when it is there.
    if (long.length > 0) return;
    ensurePrivateStateDir(folder, LABEL);
    for (const block of missing) {
      this.writePaste(folder, own, block);
      own.pastes.set(block.token, block);
    }
    writePrivateJsonAtomic(join(folder, TEXT_FILE), written, LABEL);
    own.written = written;
  }

  private writePaste(folder: string, { aside }: OwnSession, block: PasteBlock): void {
    if (block.image) {
      writePrivateJsonAtomic(join(folder, imageFile(block.token)), JSON.stringify(block), LABEL);
      return;
    }
    const path = join(folder, pasteFile(block.token));
    if (block.earlier?.keepAt(path)) return;
    const { content } = block;
    const ready = aside.get(content)?.path;
    aside.delete(content);
    if (ready) renameSync(ready, path);
    else writePrivateTextAtomic(path, content, LABEL);
  }

  private async writeAside(sessionId: string, own: OwnSession, content: string): Promise<void> {
    const aside: Aside = {};
    own.aside.set(content, aside);
    try {
      const path = await writePrivateTextAside(join(this.folder, this.nameOf(sessionId), 'paste'), content, LABEL);
      if (own.aside.get(content) !== aside) {
        rmSync(path, { force: true });
        return;
      }
      aside.path = path;
      this.update(sessionId);
    } catch {
      // It is still in the input, and tried again with the next change.
      if (own.aside.get(content) === aside) own.aside.delete(content);
    }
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
