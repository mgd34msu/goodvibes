/**
 * How a prompt really ended. `agy` answers a prompt whose request to the model failed as if all had gone
 * well, and now and then it does not answer a finished one at all. Its own log of the conversation, an
 * SQLite file, has the truth: every step is a row, and the last one tells.
 */
import { Database } from 'bun:sqlite';
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { AcpPromptFailure, AcpPromptWatch } from '@goodvibes/driver-acp';
import { byteFields } from '@goodvibes/driver-core/protobuf';
import { limitReached, modelFailure } from './model-error.ts';
import type { AntigravityProfilePaths } from './profile.ts';
import { conversationDatabase } from './session-files.ts';

/** `agy`'s numbers for the kinds of steps, and for a step that is done. */
const STEP = { message: 14, answer: 15, error: 17 } as const;
const DONE = 3;
/** The words come first in the row of an error, then a stack trace. */
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_ANSWER_BYTES = 1024 * 1024;
/** Where a stored answer keeps what the model said, and in that the tools it calls. */
const ANSWER_FIELD = 20;
const TOOL_CALL_FIELD = 7;

/** A place in the log. `file` is missing when the log did not exist yet. */
interface Mark {
  readonly file: string | undefined;
  readonly step: number;
}

interface Step {
  readonly idx: number;
  readonly step_type: number;
}

type Row = Readonly<Record<string, unknown>>;

function read<T>(path: string, query: (log: Database) => T): T | undefined {
  const log = new Database(path, { readonly: true });
  try {
    log.exec('PRAGMA busy_timeout = 100');
    const columns = log.query<{ n: number }, []>("SELECT count(*) AS n FROM pragma_table_info('steps')").get()?.n ?? 0;
    return columns > 0 ? query(log) : undefined;
  } finally {
    log.close();
  }
}

function lastStep(log: Database): Step | undefined {
  return log.query<Step, []>('SELECT idx, step_type FROM steps ORDER BY idx DESC LIMIT 1').get() ?? undefined;
}

/** Whether a step of this kind was added after another. */
function hasStepAfter(log: Database, kind: number, idx: number): boolean {
  return log.query<{ idx: number }, [number, number]>('SELECT idx FROM steps WHERE step_type = ? AND idx > ? LIMIT 1').get(kind, idx) !== null;
}

/** Whether a stored answer is the end of a reply: one that calls tools goes on after them. */
function callsNoTools(payload: unknown): boolean {
  if (!(payload instanceof Uint8Array) || payload.length > MAX_ANSWER_BYTES) return false;
  try {
    const said = byteFields(payload).filter(([field]) => field === ANSWER_FIELD);
    return said.length > 0 && !said.some(([, value]) => byteFields(value).some(([field]) => field === TOOL_CALL_FIELD));
  } catch {
    return false;
  }
}

class PromptWatch implements AcpPromptWatch {
  /** Missing when the log cannot be trusted or read. The answer's own words then have to do. */
  private readonly sentAt: Mark | undefined;
  private readonly turnBegan: Mark | undefined;
  private readonly isSteer: boolean;

  constructor(
    private readonly paths: Pick<AntigravityProfilePaths, 'geminiDir' | 'appDataDir'>,
    private readonly sessionId: string,
    turnStart: PromptWatch | undefined,
  ) {
    this.isSteer = turnStart !== undefined;
    try {
      this.sentAt = this.mark();
    } catch {
      this.sentAt = undefined;
    }
    const first = turnStart?.sentAt;
    // A log that was replaced meanwhile says nothing about the beginning of the turn.
    this.turnBegan = first && (first.file === undefined || first.file === this.sentAt?.file) ? first : this.sentAt;
  }

  private log(): { readonly path: string; readonly id: string } | undefined {
    const found = conversationDatabase(this.paths, this.sessionId);
    return found && { path: found.path, id: `${found.info.dev}:${found.info.ino}` };
  }

  private mark(): Mark | undefined {
    const log = this.log();
    if (!log) {
      // Something else in its place, such as a link, is not this conversation's log.
      const isTaken = lstatSync(join(this.paths.appDataDir, 'conversations', `${this.sessionId}.db`), { throwIfNoEntry: false });
      return isTaken ? undefined : { file: undefined, step: -1 };
    }
    return { file: log.id, step: read(log.path, lastStep)?.idx ?? -1 };
  }

  outcome(stopReason: string, isUnanswered = false): AcpPromptFailure | 'completed' | undefined {
    const { sentAt, turnBegan } = this;
    const log = sentAt && this.log();
    const writtenJustNow = !isUnanswered;
    let ending: { readonly error: string; readonly hadAnswered: boolean } | 'whole' | undefined;
    if (log && turnBegan && (sentAt.file === undefined || sentAt.file === log.id)) {
      try {
        ending = read(log.path, (db) => this.ending(db, sentAt.step, turnBegan.step));
      } catch {
        // Locked or broken: as if there were no log.
      }
    }
    const error = typeof ending === 'object' ? ending : undefined;
    // `agy` refuses a prompt for one reason only.
    if (stopReason === 'refusal') return limitReached(error?.error ?? '', writtenJustNow);
    if (error) return modelFailure(error.error, { hadAnswered: error.hadAnswered, writtenJustNow });
    return isUnanswered && ending === 'whole' ? 'completed' : undefined;
  }

  private ending(db: Database, sentAt: number, turnBegan: number): { error: string; hadAnswered: boolean } | 'whole' | undefined {
    const last = lastStep(db);
    if (!last || last.idx <= sentAt) return undefined;
    if (last.step_type === STEP.error) {
      const row = db
        .query<{ text: unknown }, [number, number]>('SELECT substr(step_payload, 1, ?) AS text FROM steps WHERE idx = ?')
        .get(MAX_ERROR_BYTES, last.idx);
      return {
        error: row?.text instanceof Uint8Array ? new TextDecoder().decode(row.text) : '',
        hadAnswered: hasStepAfter(db, STEP.answer, Math.min(sentAt, turnBegan)),
      };
    }
    if (last.step_type !== STEP.answer) return undefined;
    // The answer may still be the one to the message before.
    if (this.isSteer && !hasStepAfter(db, STEP.message, sentAt)) return undefined;
    // `SELECT *`, because older logs have no `status` and no `step_format`.
    const row = db.query<Row, [number]>('SELECT * FROM steps WHERE idx = ?').get(last.idx);
    if (row?.['status'] !== DONE) return undefined;
    const format = row['step_format'];
    return format === undefined || (format === 0 && callsNoTools(row['step_payload'])) ? 'whole' : undefined;
  }
}

export function watchAntigravityPrompt(
  paths: Pick<AntigravityProfilePaths, 'geminiDir' | 'appDataDir'>,
  sessionId: string,
  turnStart: AcpPromptWatch | undefined,
): AcpPromptWatch {
  return new PromptWatch(paths, sessionId, turnStart instanceof PromptWatch ? turnStart : undefined);
}

/** `agy` dies of a full disk with this exit code. */
const DISK_FULL_EXIT = 2;
const LOG_TAIL_BYTES = 256 * 1024;

/** Why `agy` ended by itself, when its log file says that the disk is full. */
export function antigravityDiskFull(exitCode: number | undefined, logFile: string): Error | undefined {
  if (exitCode !== DISK_FULL_EXIT) return undefined;
  let tail = '';
  let file: number | undefined;
  try {
    file = openSync(logFile, 'r');
    const { size } = lstatSync(logFile);
    const bytes = Buffer.alloc(Math.min(size, LOG_TAIL_BYTES));
    readSync(file, bytes, 0, bytes.length, size - bytes.length);
    tail = bytes.toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (file !== undefined) closeSync(file);
  }
  // The crash report comes last and is long; what led to it stands right before.
  const crash = tail.lastIndexOf('\nSIGABRT: abort');
  const lines = tail.slice(0, crash < 0 ? undefined : crash).split('\n').slice(-40);
  const isFull = lines.some((line) => /^[EW]\d{4} /.test(line) && /: (?:no space left on device|database or disk is full)$/.test(line));
  return isFull
    ? new Error('Antigravity ended because the disk is full. Make room on the computer GoodVibes runs on, then send your message again.')
    : undefined;
}
