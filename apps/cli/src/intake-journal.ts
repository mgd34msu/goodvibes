import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

/**
 * Durable headless `goodvibes run` intake recovery journal (`NativeConversationIntakeJournal`)
 * with optimistic-concurrency CAS, credential-free binding validation, and complete `stopReason`
 * & exit-code taxonomy, lifted from `main@0793f5bee:terminal-shell/src/native/native-conversation-intake*.ts`.
 */

export const HEADLESS_SCHEMA_VERSION = 1;
export const NATIVE_INTAKE_JOURNAL_MAX_BYTES = 16 * 1024 * 1024;
export const NATIVE_CONVERSATION_MAX_PROPOSALS = 3;
export const NATIVE_CONVERSATION_MAX_DECISIONS = 32;
export const MAX_BINDING_FIELD_LEN = 4096;

export type HeadlessStopReason =
  | 'completed'
  | 'native-recorded'
  | 'native-turn'
  | 'native-associated'
  | 'native-cancelled'
  | 'empty_response'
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
}

export type NativeIntakeStatusKind = 'pending' | 'recorded' | 'unknown' | 'invalid' | 'unavailable';
export type NativeIntakeNextStep = 'retry' | 'resume' | 'inspect' | 'cancel';

export interface NativeIntakeStatusReport {
  readonly status: NativeIntakeStatusKind;
  readonly nextStep: NativeIntakeNextStep;
  readonly record?: NativeIntakeJournalRecord | undefined;
  readonly notSent?: boolean | undefined;
  readonly message: string;
}

export class NativeIntakeJournalError extends Error {
  readonly code: 'conflict' | 'invalid-binding' | 'oversize' | 'mismatch';

  constructor(code: 'conflict' | 'invalid-binding' | 'oversize' | 'mismatch', message: string) {
    super(message);
    this.name = 'NativeIntakeJournalError';
    this.code = code;
  }
}

/**
 * Validate a credential-free intake binding (`endpoint` must be `http:`/`https:` with zero
 * `username`, `password`, `search`, or `hash`, and all fields non-empty `<= 4096` chars).
 */
export function validateIntakeBinding(binding: IntakeBinding): IntakeBinding {
  const fields: ReadonlyArray<[string, string]> = [
    ['endpoint', binding.endpoint],
    ['projectId', binding.projectId],
    ['workspace', binding.workspace],
    ['principalId', binding.principalId],
  ];
  for (const [k, v] of fields) {
    if (typeof v !== 'string' || v.trim().length === 0 || v.length > MAX_BINDING_FIELD_LEN) {
      throw new NativeIntakeJournalError('invalid-binding', `Intake binding field "${k}" must be non-empty and <= ${MAX_BINDING_FIELD_LEN} chars.`);
    }
    if (/[\x00-\x1f\x7f]/.test(v)) {
      throw new NativeIntakeJournalError('invalid-binding', `Intake binding field "${k}" must not contain control characters.`);
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(binding.endpoint);
  } catch {
    throw new NativeIntakeJournalError('invalid-binding', `Invalid intake binding endpoint URL: "${binding.endpoint}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new NativeIntakeJournalError('invalid-binding', `Intake binding endpoint must use http: or https: (got "${parsed.protocol}")`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new NativeIntakeJournalError('invalid-binding', 'Intake binding endpoint must not include credentials, query params, or hash fragments.');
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

export const VALID_INTAKE_STATES: ReadonlySet<NativeIntakeState> = new Set<NativeIntakeState>([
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
  if (!isPlainRecord(raw)) {
    throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: expected plain object.');
  }
  const rawBinding = raw['binding'];
  if (!isPlainRecord(rawBinding)) {
    throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: missing or invalid binding.');
  }
  let binding: IntakeBinding;
  try {
    binding = validateIntakeBinding({
      endpoint: rawBinding['endpoint'] as string,
      projectId: rawBinding['projectId'] as string,
      workspace: rawBinding['workspace'] as string,
      principalId: rawBinding['principalId'] as string,
    });
  } catch (err) {
    throw new NativeIntakeJournalError(
      'mismatch',
      `Corrupt intake journal record binding: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const rawCommand = raw['command'];
  if (!isPlainRecord(rawCommand)) {
    throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: missing or invalid command.');
  }
  if (
    !isValidIntakeIdentifier(rawCommand['requestId'])
    || !isValidIntakeIdentifier(rawCommand['inputId'])
    || typeof rawCommand['text'] !== 'string'
  ) {
    throw new NativeIntakeJournalError(
      'mismatch',
      'Corrupt intake journal record: command must include non-empty control-char-free requestId, non-empty control-char-free inputId, and string text.',
    );
  }
  if (rawCommand['continuation'] !== undefined && typeof rawCommand['continuation'] !== 'string') {
    throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: invalid command.continuation.');
  }
  if (
    rawCommand['attachments'] !== undefined
    && (!Array.isArray(rawCommand['attachments']) || !rawCommand['attachments'].every((a) => typeof a === 'string'))
  ) {
    throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: invalid command.attachments.');
  }

  const rawState = raw['state'];
  if (typeof rawState !== 'string' || !VALID_INTAKE_STATES.has(rawState as NativeIntakeState)) {
    throw new NativeIntakeJournalError('mismatch', `Corrupt intake journal record: invalid state "${String(rawState)}".`);
  }

  if (raw['sessionId'] !== undefined && !isValidIntakeIdentifier(raw['sessionId'])) {
    throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: sessionId must be a non-empty control-char-free string.');
  }
  if (raw['turnId'] !== undefined && !isValidIntakeIdentifier(raw['turnId'])) {
    throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: turnId must be a non-empty control-char-free string.');
  }

  let settled: boolean | undefined;
  if (raw['settled'] !== undefined) {
    if (typeof raw['settled'] !== 'boolean') {
      throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: settled must be a boolean.');
    }
    settled = raw['settled'];
  }

  let stage: NativeIntakeStage | undefined;
  if (raw['stage'] !== undefined) {
    if (raw['stage'] === null) {
      stage = null;
    } else if (typeof raw['stage'] === 'string' && VALID_INTAKE_STAGES.has(raw['stage'] as Exclude<NativeIntakeStage, null>)) {
      stage = raw['stage'] as NativeIntakeStage;
    } else {
      throw new NativeIntakeJournalError('mismatch', `Corrupt intake journal record: invalid stage "${String(raw['stage'])}".`);
    }
  }

  let route: NativeIntakeRoute | undefined;
  if (raw['route'] !== undefined) {
    if (raw['route'] === null) {
      route = null;
    } else if (typeof raw['route'] === 'string' && VALID_INTAKE_ROUTES.has(raw['route'] as Exclude<NativeIntakeRoute, null>)) {
      route = raw['route'] as NativeIntakeRoute;
    } else {
      throw new NativeIntakeJournalError('mismatch', `Corrupt intake journal record: invalid route "${String(raw['route'])}".`);
    }
  }

  let reason: NativeIntakeReason | undefined;
  if (raw['reason'] !== undefined) {
    if (raw['reason'] === null) {
      reason = null;
    } else if (typeof raw['reason'] === 'string' && VALID_INTAKE_REASONS.has(raw['reason'] as Exclude<NativeIntakeReason, null>)) {
      reason = raw['reason'] as NativeIntakeReason;
    } else {
      throw new NativeIntakeJournalError('mismatch', `Corrupt intake journal record: invalid reason "${String(raw['reason'])}".`);
    }
  }

  let delivery: 'hosted' | undefined;
  if (raw['delivery'] !== undefined) {
    if (raw['delivery'] !== 'hosted') {
      throw new NativeIntakeJournalError('mismatch', `Corrupt intake journal record: invalid delivery "${String(raw['delivery'])}".`);
    }
    delivery = 'hosted';
  }

  let hostedSource: string | undefined;
  if (raw['hostedSource'] !== undefined) {
    if (!isValidIntakeIdentifier(raw['hostedSource'])) {
      throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: hostedSource must be a non-empty control-char-free string.');
    }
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
      throw new NativeIntakeJournalError(
        'mismatch',
        'Corrupt intake journal record: dispatch must include a positive integer sourceRevision.',
      );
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
      throw new NativeIntakeJournalError(
        'mismatch',
        'Corrupt intake journal record: execution must include a positive integer sourceRevision and non-empty control-char-free string target.',
      );
    }
    execution = {
      sourceRevision: raw['execution']['sourceRevision'],
      target: raw['execution']['target'],
    };
  }

  if (dispatch && (execution || delivery === 'hosted')) {
    throw new NativeIntakeJournalError(
      'mismatch',
      'Corrupt intake journal record: local dispatch fence is mutually exclusive with execution/hosted delivery.',
    );
  }
  if (raw['updatedAt'] !== undefined && typeof raw['updatedAt'] !== 'string') {
    throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal record: updatedAt must be a string.');
  }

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
  };
}

interface JournalFileShape {
  readonly version: 1;
  readonly records: NativeIntakeJournalRecord[];
}

/**
 * Durable optimistic-concurrency intake journal (`~/.goodvibes/next/headless-intake-journal.json`, `0o600`).
 * One in-flight record per `(endpoint, projectId, workspace, principalId)` binding; CAS-checked writes.
 */
export class NativeConversationIntakeJournal {
  constructor(readonly filePath: string) {}

  private load(): JournalFileShape {
    if (!existsSync(this.filePath)) return { version: 1, records: [] };
    const st = statSync(this.filePath);
    if (!st.isFile()) {
      throw new NativeIntakeJournalError('mismatch', 'Intake journal path is not a regular file.');
    }
    if (st.size > NATIVE_INTAKE_JOURNAL_MAX_BYTES) {
      throw new NativeIntakeJournalError('oversize', `Intake journal exceeds ${NATIVE_INTAKE_JOURNAL_MAX_BYTES} byte limit.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown;
    } catch (err) {
      throw new NativeIntakeJournalError(
        'mismatch',
        `Corrupt intake journal JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isPlainRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['records'])) {
      throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal format.');
    }
    const seenBindings = new Set<string>();
    const records = (parsed['records'] as unknown[]).map((entry) => {
      const validated = validateJournalRecord(entry);
      const key = bindingKey(validated.binding);
      if (seenBindings.has(key)) {
        throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal: duplicate record for the same binding.');
      }
      seenBindings.add(key);
      return validated;
    });
    return { version: 1, records };
  }

  private persist(data: JournalFileShape): void {
    const serialized = `${JSON.stringify(data, null, 2)}\n`;
    if (Buffer.byteLength(serialized, 'utf8') > NATIVE_INTAKE_JOURNAL_MAX_BYTES) {
      throw new NativeIntakeJournalError('oversize', `Intake journal exceeds ${NATIVE_INTAKE_JOURNAL_MAX_BYTES} byte limit.`);
    }
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, serialized, { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  get(rawBinding: IntakeBinding): NativeIntakeJournalRecord | undefined {
    const binding = validateIntakeBinding(rawBinding);
    const key = bindingKey(binding);
    return this.load().records.find((r) => bindingKey(r.binding) === key);
  }

  private withLock<T>(fn: () => T): T {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const lockPath = `${this.filePath}.lock`;
    let fd: number | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fd = openSync(lockPath, 'wx', 0o600);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw err;
        // Reclaim stale lock older than 10s
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 10_000) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
        throw new NativeIntakeJournalError('conflict', 'Another headless CLI process is currently mutating the intake journal.');
      }
    }
    if (fd === undefined) {
      throw new NativeIntakeJournalError('conflict', 'Unable to acquire headless intake journal lock.');
    }
    try {
      return fn();
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
      try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }

  /**
   * Optimistic-concurrency CAS save: `expectedRequestId` must match the existing record's `requestId`
   * (or `null` when inserting a new in-flight record). Throws `NativeIntakeJournalError('conflict')` on mismatch.
   */
  save(
    rawBinding: IntakeBinding,
    record: Omit<NativeIntakeJournalRecord, 'binding' | 'updatedAt'>,
    expectedRequestId: string | null,
  ): NativeIntakeJournalRecord {
    const binding = validateIntakeBinding(rawBinding);
    if (record.dispatch && (record.execution || record.delivery === 'hosted')) {
      throw new NativeIntakeJournalError('mismatch', 'Local dispatch fence is mutually exclusive with execution/hosted delivery.');
    }
    return this.withLock(() => {
      const data = this.load();
      const key = bindingKey(binding);
      const idx = data.records.findIndex((r) => bindingKey(r.binding) === key);
      const existing = idx >= 0 ? data.records[idx] : undefined;

      if (expectedRequestId === null && existing !== undefined) {
        throw new NativeIntakeJournalError(
          'conflict',
          `Binding already has an in-flight intake record (${existing.command.requestId}). Inspect with --intake-status.`,
        );
      }
      if (expectedRequestId !== null && existing?.command.requestId !== expectedRequestId) {
        throw new NativeIntakeJournalError(
          'conflict',
          `CAS mismatch: expected requestId "${expectedRequestId}", found "${existing?.command.requestId ?? '(none)'}".`,
        );
      }

      const full: NativeIntakeJournalRecord = {
        ...record,
        binding,
        updatedAt: new Date().toISOString(),
      };
      if (idx >= 0) data.records[idx] = full;
      else data.records.push(full);
      this.persist(data);
      return full;
    });
  }

  /** Remove an in-flight record only if `requestId` and `inputId` match exactly. */
  remove(rawBinding: IntakeBinding, requestId: string, inputId: string): boolean {
    const binding = validateIntakeBinding(rawBinding);
    return this.withLock(() => {
      const data = this.load();
      const key = bindingKey(binding);
      const idx = data.records.findIndex((r) => bindingKey(r.binding) === key);
      if (idx < 0) return false;
      const existing = data.records[idx]!;
      if (existing.command.requestId !== requestId || existing.command.inputId !== inputId) {
        throw new NativeIntakeJournalError('mismatch', 'Cannot remove intake record: requestId/inputId payload mismatch.');
      }
      data.records.splice(idx, 1);
      this.persist(data);
      return true;
    });
  }

  /**
   * Acquire the journal lock (failing closed with `conflict` if another process is actively mutating)
   * and unlink `filePath` ONLY if the file is still corrupt or oversize under the lock.
   * Returns `true` if the corrupt journal was reset, `false` if it became valid/absent concurrently.
   */
  resetCorruptJournal(): boolean {
    return this.withLock(() => {
      if (!existsSync(this.filePath)) return false;
      let corrupt = false;
      try {
        this.load();
      } catch (err) {
        if (err instanceof NativeIntakeJournalError && (err.code === 'oversize' || err.code === 'mismatch')) {
          corrupt = true;
        } else {
          throw err;
        }
      }
      if (!corrupt) return false;
      rmSync(this.filePath, { force: true });
      return true;
    });
  }

  /** Compute actionable recovery status for `--intake-status` (never throws on corrupt/oversize journals). */
  inspectStatus(rawBinding: IntakeBinding): NativeIntakeStatusReport {
    let existing: NativeIntakeJournalRecord | undefined;
    try {
      existing = this.get(rawBinding);
    } catch (err) {
      return {
        status: 'invalid',
        nextStep: 'cancel',
        message: `Headless intake journal is invalid or unreadable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!existing) {
      return {
        status: 'recorded',
        nextStep: 'inspect',
        message: 'No pending or interrupted headless intake record for this workspace.',
      };
    }
    const safeRequestId = sanitizeDisplayText(existing.command.requestId);
    if (existing.state === 'captured') {
      return {
        status: 'pending',
        nextStep: 'retry',
        record: existing,
        notSent: true,
        message: `Captured intake "${safeRequestId}" was never dispatched; run --intake-retry or --intake-cancel.`,
      };
    }
    if (existing.state === 'processing' || (existing.state === 'turn' && !existing.settled)) {
      return {
        status: 'unknown',
        nextStep: 'resume',
        record: existing,
        notSent: false,
        message: `In-flight intake "${safeRequestId}" (${existing.state}) was interrupted; run --intake-resume or --intake-cancel.`,
      };
    }
    if (existing.state === 'blocked' || existing.state === 'refused') {
      const safeReason = existing.reason ? sanitizeDisplayText(existing.reason) : 'unspecified';
      return {
        status: 'invalid',
        nextStep: 'cancel',
        record: existing,
        message: `Intake "${safeRequestId}" is ${existing.state} (${safeReason}); run --intake-cancel to clear.`,
      };
    }
    return {
      status: 'recorded',
      nextStep: 'inspect',
      record: existing,
      message: `Intake "${safeRequestId}" is settled (${existing.state}).`,
    };
  }
}
