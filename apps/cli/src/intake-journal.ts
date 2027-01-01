import { Database } from 'bun:sqlite';
import { closeSync, lstatSync, openSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { isProcessRunning, processName } from '@goodvibes/sandbox';
import { assertNotSymlinkOrDir, ensurePrivateStateDir, writePrivateJsonAtomic } from './private-state-file.ts';

/**
 * What is kept of each `goodvibes run` until it is over, so that one that was cut off can be sent again or gone on with
 * (`--intake-status`, `--intake-retry`, `--intake-resume`, `--intake-cancel`). Also the reasons a run ends with, and their exit codes.
 */

export const HEADLESS_SCHEMA_VERSION = 1;
const MAX_BINDING_FIELD_LEN = 4096;
/** Writing takes a few milliseconds. Whoever has the lock for longer hangs. */
const LOCK_WAIT_MS = 30_000;

export type HeadlessStopReason =
  | 'completed'
  | 'native-recorded'
  | 'native-turn'
  | 'native-associated'
  | 'native-cancelled'
  | 'empty_response'
  | 'action_refused'
  | 'preflight_failed'
  | 'context_overflow'
  | 'unexpected_error'
  | 'error'
  | 'disconnected'
  | 'max_turns'
  | 'budget_exceeded'
  | 'native-blocked'
  | 'native-refused'
  | 'native-unavailable'
  | 'invalid-input'
  | 'usage_error'
  | 'schema_error'
  | 'native-unknown'
  | 'timeout'
  | 'cancelled';

export function exitCodeForStopReason(stopReason: HeadlessStopReason): number {
  switch (stopReason) {
    case 'completed':
    case 'native-recorded':
    case 'native-turn':
    case 'native-associated':
    case 'native-cancelled':
      return 0;
    case 'invalid-input':
    case 'usage_error':
      return 2;
    case 'native-unknown':
    case 'budget_exceeded':
    case 'disconnected':
      return 3;
    case 'timeout':
      return 124;
    case 'cancelled':
      return 130;
    default:
      return 1;
  }
}

export type NativeIntakeState =
  | 'captured'
  | 'processing'
  | 'turn'
  | 'blocked'
  | 'refused'
  | 'associated'
  | 'cancelled';

export type NativeIntakeStage = 'routing' | 'extracting' | 'checking' | 'deciding' | 'waiting' | null;
export type NativeIntakeRoute = 'converse' | 'answer' | 'contract' | null;
export type NativeIntakeReason = 'unsupported-source' | 'missing-context' | 'semantic' | 'exhausted' | 'decision-model' | null;

/** Where a run was started: which GoodVibes, which folder, which user. */
export interface IntakeBinding {
  readonly endpoint: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly principalId: string;
}

export interface IntakeCommandPayload {
  readonly requestId: string;
  readonly inputId: string;
  readonly text: string;
  readonly continuation?: string | undefined;
  readonly attachments?: readonly string[] | undefined;
}

export interface NativeIntakeJournalRecord {
  readonly binding: IntakeBinding;
  readonly command: IntakeCommandPayload;
  readonly state: NativeIntakeState;
  readonly sessionId?: string | undefined;
  /** Its message in the chat. Missing until the service has taken it, and in what 4.4.0 wrote. */
  readonly messageId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly settled?: boolean | undefined;
  readonly stage?: NativeIntakeStage | undefined;
  readonly route?: NativeIntakeRoute | undefined;
  readonly reason?: NativeIntakeReason | undefined;
  readonly delivery?: 'hosted' | undefined;
  readonly hostedSource?: string | undefined;
  readonly dispatch?: { readonly sourceRevision: number } | undefined;
  readonly execution?: { readonly sourceRevision: number; readonly target: string } | undefined;
  readonly updatedAt: string;
  /** The process that does the run (see `processName`). While it lives, the run isn't cut off. Missing in what 4.4.0 wrote. */
  readonly process?: string | undefined;
}

export type NativeIntakeStatusKind = 'pending' | 'recorded' | 'unknown' | 'invalid' | 'unavailable';
export type NativeIntakeNextStep = 'retry' | 'resume' | 'inspect' | 'cancel';

export interface NativeIntakeStatusReport {
  readonly status: NativeIntakeStatusKind;
  readonly nextStep: NativeIntakeNextStep;
  /** The newest of them. */
  readonly record?: NativeIntakeJournalRecord | undefined;
  readonly notSent?: boolean | undefined;
  /** How many runs of this folder were cut off. */
  readonly runs?: number | undefined;
  readonly message: string;
}

export class NativeIntakeJournalError extends Error {
  readonly code: 'conflict' | 'invalid-binding' | 'mismatch';

  constructor(code: 'conflict' | 'invalid-binding' | 'mismatch', message: string) {
    super(message);
    this.name = 'NativeIntakeJournalError';
    this.code = code;
  }
}

/** The sentence goes on from "What was kept of the runs that were cut off can't be read: ". */
const damaged = (what: string): NativeIntakeJournalError =>
  new NativeIntakeJournalError('mismatch', `its file is damaged (${what}).`);

/** Refuses an address with a password or anything else in it that has no place in a file. */
export function validateIntakeBinding(binding: IntakeBinding): IntakeBinding {
  const fields: ReadonlyArray<[string, string]> = [
    ['the address of GoodVibes', binding.endpoint],
    ['the name of the folder', binding.projectId],
    ['the path of the folder', binding.workspace],
    ['the user name', binding.principalId],
  ];
  for (const [what, value] of fields) {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_BINDING_FIELD_LEN) {
      throw new NativeIntakeJournalError('invalid-binding', `${what} is empty or longer than ${MAX_BINDING_FIELD_LEN} characters.`);
    }
    if (CONTROL_CHAR_RE.test(value)) {
      throw new NativeIntakeJournalError('invalid-binding', `${what} has a line break or another control character in it.`);
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(binding.endpoint);
  } catch {
    throw new NativeIntakeJournalError('invalid-binding', `"${binding.endpoint}" is not an address.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new NativeIntakeJournalError('invalid-binding', `the address of GoodVibes has to begin with http:// or https://, not with ${parsed.protocol}//`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new NativeIntakeJournalError('invalid-binding', 'the address of GoodVibes may have no name, no password and nothing after ? or # in it.');
  }
  return {
    endpoint: `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`,
    projectId: binding.projectId.trim(),
    workspace: binding.workspace.trim(),
    principalId: binding.principalId.trim(),
  };
}

function bindingKey(b: IntakeBinding): string {
  return JSON.stringify([b.endpoint, b.projectId, b.workspace, b.principalId]);
}

const VALID_INTAKE_STATES: ReadonlySet<NativeIntakeState> = new Set<NativeIntakeState>([
  'captured',
  'processing',
  'turn',
  'blocked',
  'refused',
  'associated',
  'cancelled',
]);

const VALID_INTAKE_STAGES: ReadonlySet<Exclude<NativeIntakeStage, null>> = new Set([
  'routing',
  'extracting',
  'checking',
  'deciding',
  'waiting',
]);

const VALID_INTAKE_ROUTES: ReadonlySet<Exclude<NativeIntakeRoute, null>> = new Set([
  'converse',
  'answer',
  'contract',
]);

export const VALID_INTAKE_REASONS: ReadonlySet<Exclude<NativeIntakeReason, null>> = new Set([
  'unsupported-source',
  'missing-context',
  'semantic',
  'exhausted',
  'decision-model',
]);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isValidIntakeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateJournalRecord(raw: unknown): NativeIntakeJournalRecord {
  if (!isPlainRecord(raw)) throw damaged('an entry is no object');
  const rawBinding = raw['binding'];
  if (!isPlainRecord(rawBinding)) throw damaged('binding');
  let binding: IntakeBinding;
  try {
    binding = validateIntakeBinding({
      endpoint: rawBinding['endpoint'] as string,
      projectId: rawBinding['projectId'] as string,
      workspace: rawBinding['workspace'] as string,
      principalId: rawBinding['principalId'] as string,
    });
  } catch (err) {
    throw damaged(`binding: ${err instanceof Error ? err.message : String(err)}`);
  }

  const rawCommand = raw['command'];
  if (!isPlainRecord(rawCommand)) throw damaged('command');
  if (
    !isValidIntakeIdentifier(rawCommand['requestId'])
    || !isValidIntakeIdentifier(rawCommand['inputId'])
    || typeof rawCommand['text'] !== 'string'
  ) {
    throw damaged('command.requestId, command.inputId or command.text');
  }
  if (rawCommand['continuation'] !== undefined && typeof rawCommand['continuation'] !== 'string') throw damaged('command.continuation');
  if (
    rawCommand['attachments'] !== undefined
    && (!Array.isArray(rawCommand['attachments']) || !rawCommand['attachments'].every((a) => typeof a === 'string'))
  ) {
    throw damaged('command.attachments');
  }

  const rawState = raw['state'];
  if (typeof rawState !== 'string' || !VALID_INTAKE_STATES.has(rawState as NativeIntakeState)) throw damaged(`state: ${String(rawState)}`);

  if (raw['sessionId'] !== undefined && !isValidIntakeIdentifier(raw['sessionId'])) throw damaged('sessionId');
  if (raw['messageId'] !== undefined && !isValidIntakeIdentifier(raw['messageId'])) throw damaged('messageId');
  if (raw['turnId'] !== undefined && !isValidIntakeIdentifier(raw['turnId'])) throw damaged('turnId');

  let settled: boolean | undefined;
  if (raw['settled'] !== undefined) {
    if (typeof raw['settled'] !== 'boolean') throw damaged('settled');
    settled = raw['settled'];
  }

  let stage: NativeIntakeStage | undefined;
  if (raw['stage'] !== undefined) {
    if (raw['stage'] === null) {
      stage = null;
    } else if (typeof raw['stage'] === 'string' && VALID_INTAKE_STAGES.has(raw['stage'] as Exclude<NativeIntakeStage, null>)) {
      stage = raw['stage'] as NativeIntakeStage;
    } else {
      throw damaged(`stage: ${String(raw['stage'])}`);
    }
  }

  let route: NativeIntakeRoute | undefined;
  if (raw['route'] !== undefined) {
    if (raw['route'] === null) {
      route = null;
    } else if (typeof raw['route'] === 'string' && VALID_INTAKE_ROUTES.has(raw['route'] as Exclude<NativeIntakeRoute, null>)) {
      route = raw['route'] as NativeIntakeRoute;
    } else {
      throw damaged(`route: ${String(raw['route'])}`);
    }
  }

  let reason: NativeIntakeReason | undefined;
  if (raw['reason'] !== undefined) {
    if (raw['reason'] === null) {
      reason = null;
    } else if (typeof raw['reason'] === 'string' && VALID_INTAKE_REASONS.has(raw['reason'] as Exclude<NativeIntakeReason, null>)) {
      reason = raw['reason'] as NativeIntakeReason;
    } else {
      throw damaged(`reason: ${String(raw['reason'])}`);
    }
  }

  let delivery: 'hosted' | undefined;
  if (raw['delivery'] !== undefined) {
    if (raw['delivery'] !== 'hosted') throw damaged(`delivery: ${String(raw['delivery'])}`);
    delivery = 'hosted';
  }

  let hostedSource: string | undefined;
  if (raw['hostedSource'] !== undefined) {
    if (!isValidIntakeIdentifier(raw['hostedSource'])) throw damaged('hostedSource');
    hostedSource = raw['hostedSource'];
  }

  let dispatch: { readonly sourceRevision: number } | undefined;
  if (raw['dispatch'] !== undefined) {
    if (
      !isPlainRecord(raw['dispatch'])
      || typeof raw['dispatch']['sourceRevision'] !== 'number'
      || !Number.isInteger(raw['dispatch']['sourceRevision'])
      || raw['dispatch']['sourceRevision'] < 1
    ) {
      throw damaged('dispatch');
    }
    dispatch = { sourceRevision: raw['dispatch']['sourceRevision'] };
  }

  let execution: { readonly sourceRevision: number; readonly target: string } | undefined;
  if (raw['execution'] !== undefined) {
    if (
      !isPlainRecord(raw['execution'])
      || typeof raw['execution']['sourceRevision'] !== 'number'
      || !Number.isInteger(raw['execution']['sourceRevision'])
      || raw['execution']['sourceRevision'] < 1
      || !isValidIntakeIdentifier(raw['execution']['target'])
    ) {
      throw damaged('execution');
    }
    execution = {
      sourceRevision: raw['execution']['sourceRevision'],
      target: raw['execution']['target'],
    };
  }

  // One says that the message was on its way, the other that it had arrived.
  if (dispatch && (execution || delivery === 'hosted')) throw damaged('dispatch beside execution or delivery');
  if (raw['updatedAt'] !== undefined && typeof raw['updatedAt'] !== 'string') throw damaged('updatedAt');
  if (raw['process'] !== undefined && typeof raw['process'] !== 'string') throw damaged('process');

  const command: IntakeCommandPayload = {
    requestId: rawCommand['requestId'],
    inputId: rawCommand['inputId'],
    text: rawCommand['text'],
    ...(rawCommand['continuation'] !== undefined ? { continuation: rawCommand['continuation'] } : {}),
    ...(rawCommand['attachments'] !== undefined ? { attachments: [...(rawCommand['attachments'] as string[])] } : {}),
  };

  return {
    binding,
    command,
    state: rawState as NativeIntakeState,
    ...(raw['sessionId'] !== undefined ? { sessionId: raw['sessionId'] } : {}),
    ...(raw['messageId'] !== undefined ? { messageId: raw['messageId'] } : {}),
    ...(raw['turnId'] !== undefined ? { turnId: raw['turnId'] } : {}),
    ...(settled !== undefined ? { settled } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    ...(hostedSource !== undefined ? { hostedSource } : {}),
    ...(dispatch !== undefined ? { dispatch } : {}),
    ...(execution !== undefined ? { execution } : {}),
    updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : '',
    ...(raw['process'] !== undefined ? { process: raw['process'] } : {}),
  };
}

interface JournalFileShape {
  readonly version: 1;
  readonly records: NativeIntakeJournalRecord[];
}

let ownName: string | null | undefined;
const thisProcess = (): string | null => (ownName ??= processName(process.pid));

/** `~/.goodvibes/v4/headless-intake-journal.json`: a record for each run that isn't over, also for several in one folder. */
export class NativeConversationIntakeJournal {
  constructor(readonly filePath: string) {}

  private load(): JournalFileShape {
    const st = lstatSync(this.filePath, { throwIfNoEntry: false });
    if (!st) return { version: 1, records: [] };
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new NativeIntakeJournalError('mismatch', `${this.filePath} is not a regular file.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
    } catch (err) {
      throw damaged(err instanceof Error ? err.message : String(err));
    }
    if (!isPlainRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['records'])) throw damaged('version or records');
    return { version: 1, records: (parsed['records'] as unknown[]).map(validateJournalRecord) };
  }

  private persist(data: JournalFileShape): void {
    writePrivateJsonAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`, 'intake journal');
  }

  /** The runs of this folder that were cut off, the newest first. Those that another process still works on are left out. */
  cutOff(rawBinding: IntakeBinding): NativeIntakeJournalRecord[] {
    const key = bindingKey(validateIntakeBinding(rawBinding));
    return this.load().records
      .filter((r) => bindingKey(r.binding) === key && !(r.process && r.process !== thisProcess() && isProcessRunning(r.process)))
      .reverse()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** The newest of them. */
  get(rawBinding: IntakeBinding): NativeIntakeJournalRecord | undefined {
    return this.cutOff(rawBinding)[0];
  }

  /** Runs that begin or end at the same moment wait for each other. SQLite's lock ends with the process that has it, however that ends. */
  private withLock<T>(fn: () => T): T {
    ensurePrivateStateDir(dirname(this.filePath), 'intake journal');
    const lockPath = `${this.filePath}.lock.sqlite`;
    assertNotSymlinkOrDir(lockPath, 'intake journal');
    closeSync(openSync(lockPath, 'a', 0o600));
    const lock = new Database(lockPath);
    try {
      lock.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS};`);
      try {
        lock.exec('BEGIN EXCLUSIVE;');
      } catch (err) {
        if ((err as { code?: unknown }).code !== 'SQLITE_BUSY') throw err;
        throw new NativeIntakeJournalError('conflict', `Another \`goodvibes run\` has held ${lockPath} for ${LOCK_WAIT_MS / 1000} seconds. It seems to hang.`);
      }
      return fn();
    } finally {
      lock.close();
    }
  }

  /** Writes the record of a run. With `expectedRequestId` it has to be there already; `null` begins a new one. */
  save(
    rawBinding: IntakeBinding,
    record: Omit<NativeIntakeJournalRecord, 'binding' | 'updatedAt' | 'process'>,
    expectedRequestId: string | null,
  ): NativeIntakeJournalRecord {
    const binding = validateIntakeBinding(rawBinding);
    return this.withLock(() => {
      const data = this.load();
      const idx = expectedRequestId === null ? -1 : this.indexOf(data, binding, expectedRequestId);
      if (expectedRequestId !== null && idx < 0) {
        throw new NativeIntakeJournalError('conflict', 'The run that was cut off is no longer kept. Another command has removed it.');
      }
      const name = thisProcess();
      const full = validateJournalRecord({
        ...record,
        binding,
        updatedAt: new Date().toISOString(),
        ...(name ? { process: name } : {}),
      });
      if (idx >= 0) data.records[idx] = full;
      else data.records.push(full);
      this.persist(data);
      return full;
    });
  }

  private indexOf(data: JournalFileShape, binding: IntakeBinding, requestId: string): number {
    const key = bindingKey(binding);
    return data.records.findIndex((r) => bindingKey(r.binding) === key && r.command.requestId === requestId);
  }

  /** Whether the run was still kept. */
  remove(rawBinding: IntakeBinding, requestId: string, inputId: string): boolean {
    const binding = validateIntakeBinding(rawBinding);
    return this.withLock(() => {
      const data = this.load();
      const idx = this.indexOf(data, binding, requestId);
      if (idx < 0) return false;
      if (data.records[idx]!.command.inputId !== inputId) {
        throw new NativeIntakeJournalError('mismatch', 'The run is kept with another message by now.');
      }
      data.records.splice(idx, 1);
      this.persist(data);
      return true;
    });
  }

  /** Removes the file when it is damaged. `false` when it isn't any longer. */
  resetCorruptJournal(): boolean {
    return this.withLock(() => {
      assertNotSymlinkOrDir(this.filePath, 'intake journal');
      try {
        this.load();
        return false;
      } catch (err) {
        if (!(err instanceof NativeIntakeJournalError)) throw err;
      }
      rmSync(this.filePath, { force: true });
      return true;
    });
  }

  /** What `--intake-status` says. */
  inspectStatus(rawBinding: IntakeBinding): NativeIntakeStatusReport {
    const forget = 'To forget it: goodvibes run --intake-cancel';
    let all: readonly NativeIntakeJournalRecord[];
    try {
      all = this.cutOff(rawBinding);
    } catch (err) {
      return {
        status: 'invalid',
        nextStep: 'cancel',
        message: `What was kept of the runs that were cut off can't be read: ${err instanceof Error ? err.message : String(err)}\n${forget}`,
      };
    }
    const [newest] = all;
    if (!newest) {
      return {
        status: 'recorded',
        nextStep: 'inspect',
        message: 'No run was cut off in this folder.',
      };
    }
    const found = { record: newest, runs: all.length };
    const several = all.length > 1 ? `${all.length} runs were cut off in this folder. This is about the newest; the others come after it.\n` : '';
    if (newest.state === 'captured') {
      return {
        ...found,
        status: 'pending',
        nextStep: 'retry',
        notSent: true,
        message: `${several}A run was cut off before its message was sent. To send it: goodvibes run --intake-retry\n${forget}`,
      };
    }
    if (newest.state === 'processing' || (newest.state === 'turn' && !newest.settled)) {
      return {
        ...found,
        status: 'unknown',
        nextStep: 'resume',
        notSent: false,
        message: `${several}A run was cut off after its message was sent. To go on with it, or for the answer that came: goodvibes run --intake-resume\n${forget}`,
      };
    }
    if (newest.state === 'blocked' || newest.state === 'refused') {
      return {
        ...found,
        status: 'invalid',
        nextStep: 'cancel',
        message: `${several}The message of a run was refused${newest.reason ? ` (${newest.reason})` : ''}.\n${forget}`,
      };
    }
    return {
      ...found,
      status: 'recorded',
      nextStep: 'inspect',
      message: 'The last run in this folder is done.',
    };
  }
}
