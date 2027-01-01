/** Writes down what is not sent yet while it is being written, so that it is there again when the app ended without a chance to keep it. */
import { readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { KeptOfChat } from '@goodvibes/client-runtime';
import { isProcessRunning, processName } from '@goodvibes/sandbox';
import { privateFile, privateFolder, remove, type FilesBeside, type Steps } from '../async-file-writer.ts';
import { readRegularPrivateFile } from '../private-state-file.ts';
import type { UnansweredMessage } from '../send-message.ts';
import { isSamePaste, tokensIn, type ComposerDraft, type PasteBlock } from './composer.ts';
import { readImageBlock } from './draft-images.ts';
import type { EnteredLine } from './input-line-queue.ts';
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

/** What is on the disk of a session, as far as this app knows it. */
interface OwnSession {
  /** What the app starts with anyway, as `stateOf` gives it. */
  start: string;
  /** Its text as it was kept when the session was left. */
  kept: string;
  /** What the folder of this session holds. Undefined when there is none, and empty while it isn't certain. */
  written?: string | undefined;
  /** The pastes in that folder, by their tokens. */
  readonly pastes: Map<string, PasteBlock>;
}

const WRITE_EVERY_MS = 250;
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

function* writePaste(folder: string, block: PasteBlock): Steps {
  if (block.image) {
    yield* privateFile(join(folder, imageFile(block.token)), JSON.stringify(block), LABEL);
    return;
  }
  const path = join(folder, pasteFile(block.token));
  if (block.earlier && (yield* block.earlier.keepAt(path))) return;
  yield* privateFile(path, block.content, LABEL);
}

const sessionIn = (name: string): string => decodeURIComponent(name.slice(0, name.lastIndexOf('@')));

/** Each app has a folder of its own for each session, named after its process. */
export class LiveDrafts {
  private readonly sessions = new Map<string, OwnSession>();
  private readonly changed = new Set<string>();
  private last: { readonly sessionId: string; readonly text: string; readonly entered: readonly EnteredMessage[] } =
    { sessionId: '', text: '', entered: [] };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private app: string | undefined;

  constructor(
    private readonly folder: string,
    private readonly files: FilesBeside,
    /** What there is of a session, without what must not be written down. */
    private readonly unsentOf: (sessionId: string) => UnsentText,
  ) {}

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

  /** Has what changed written down now, without waiting for the moment. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const changed = [...this.changed];
    this.changed.clear();
    for (const sessionId of changed) {
      const unsent = this.unsentOf(sessionId);
      this.files.order(() => this.write(sessionId, unsent), `unsent in ${sessionId}`);
    }
  }

  /** `kept` is the text that the app starts with in the session anyway. Undefined when it is only here. */
  keep(sessionId: string, { draft, unanswered }: UnsentText): (kept: string | undefined) => Steps {
    this.changed.delete(sessionId);
    const unsent = this.unsentOf(sessionId);
    return (kept) => {
      Object.assign(this.own(sessionId), { start: kept === undefined ? NOTHING : stateOf(draft.text, unanswered), kept: kept ?? '' });
      return this.write(sessionId, unsent);
    };
  }

  /** What there is, from this app or another one. */
  kept(): readonly KeptOfChat[] {
    return filesIn(this.folder).map((name) => ({ sessionId: sessionIn(name), service: this.serviceOf(name) }));
  }

  /** The session is gone, and what was written in it as well. */
  *forget({ sessionId, service }: KeptOfChat): Steps {
    for (const name of [...this.leftIn(sessionId), this.nameOf(sessionId)]) if (this.serviceOf(name) === service) yield* this.drop(name, sessionId);
  }

  /** This computer has nothing to do with the service any more. What another app that runs has written there goes as well. */
  *forgetService(service: string): Steps {
    for (const name of filesIn(this.folder)) if (this.serviceOf(name) === service) yield* this.drop(name, sessionIn(name));
  }

  private *drop(name: string, sessionId: string): Steps {
    yield* remove(join(this.folder, name));
    if (name !== this.nameOf(sessionId)) return;
    this.sessions.delete(sessionId);
    this.changed.delete(sessionId);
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
      if (typeof text !== 'string') this.files.order(() => remove(join(this.folder, name)));
      if (typeof text !== 'string' || (kept && kept !== before)) return [];
      return [{ name, text, unanswered: readUnanswered(unanswered), service: this.serviceOf(name), at: changedAt(file) }];
    }).sort((a, b) => b.at - a.at)[0];
    if (!left) return undefined;
    const folder = join(this.folder, this.nameOf(sessionId));
    // What was ordered for this session before was not meant for what is there from now on.
    this.files.finish();
    try {
      renameSync(join(this.folder, left.name), folder);
    } catch {
      return undefined;
    }
    const tokens = tokensIn(left.text);
    const pasteBlocks = tokens.flatMap((token) => readPaste(folder, token) ?? []);
    // Pastes that were deleted again, and one that was cut off.
    const known = new Set([TEXT_FILE, ...tokens.flatMap((token) => [pasteFile(token), imageFile(token)])]);
    const others = filesIn(folder).filter((file) => !known.has(file));
    for (const file of others) this.files.order(() => remove(join(folder, file)));
    const pastes = new Map(pasteBlocks.map((block) => [block.token, block]));
    this.sessions.set(sessionId, { start: stateOf(kept, []), kept, written: '', pastes });
    return { draft: { text: left.text, cursor: left.text.length, pasteBlocks }, unanswered: left.unanswered, service: left.service };
  }

  private own(sessionId: string): OwnSession {
    const own = this.sessions.get(sessionId) ?? { start: NOTHING, kept: '', pastes: new Map() };
    this.sessions.set(sessionId, own);
    return own;
  }

  private *write(sessionId: string, { draft: { text, pasteBlocks }, unanswered, service }: UnsentText): Steps {
    const own = this.own(sessionId);
    const folder = join(this.folder, this.nameOf(sessionId));
    if (stateOf(text, unanswered) === own.start) {
      if (own.written === undefined) return;
      own.written = '';
      own.pastes.clear();
      yield* remove(folder);
      own.written = undefined;
      return;
    }
    const missing = pasteBlocks.filter((block) => {
      const before = own.pastes.get(block.token);
      return text.includes(block.token) && !(before && isSamePaste(before, block));
    });
    const written = JSON.stringify({ text, before: own.kept, unanswered, service });
    if (written === own.written && missing.length === 0) return;
    // What fails is still in the input, and is written again with the next change.
    own.written = '';
    yield* privateFolder(folder, LABEL);
    // A token means nothing without its paste, so that one comes first.
    for (const block of missing) {
      own.pastes.delete(block.token);
      yield* writePaste(folder, block);
      own.pastes.set(block.token, block);
    }
    yield* privateFile(join(folder, TEXT_FILE), written, LABEL);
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
