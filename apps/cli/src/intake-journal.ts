import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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
  readonly notSent?: true | undefined;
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
  return `${b.endpoint}\0${b.projectId}\0${b.workspace}\0${b.principalId}`;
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
    if (st.size > NATIVE_INTAKE_JOURNAL_MAX_BYTES) {
      throw new NativeIntakeJournalError('oversize', `Intake journal exceeds ${NATIVE_INTAKE_JOURNAL_MAX_BYTES} byte limit.`);
    }
    const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as JournalFileShape;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.records)) {
      throw new NativeIntakeJournalError('mismatch', 'Corrupt intake journal format.');
    }
    return { version: 1, records: [...parsed.records] };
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

  /** Compute actionable recovery status for `--intake-status`. */
  inspectStatus(rawBinding: IntakeBinding): NativeIntakeStatusReport {
    const existing = this.get(rawBinding);
    if (!existing) {
      return {
        status: 'recorded',
        nextStep: 'inspect',
        message: 'No pending or interrupted headless intake record for this workspace.',
      };
    }
    if (existing.state === 'captured') {
      return {
        status: 'pending',
        nextStep: 'retry',
        record: existing,
        notSent: true,
        message: `Captured intake "${existing.command.requestId}" was never dispatched; run --intake-retry or --intake-cancel.`,
      };
    }
    if (existing.state === 'processing' || (existing.state === 'turn' && !existing.settled)) {
      return {
        status: 'unknown',
        nextStep: 'resume',
        record: existing,
        message: `In-flight intake "${existing.command.requestId}" (${existing.state}) was interrupted; run --intake-resume or --intake-cancel.`,
      };
    }
    if (existing.state === 'blocked' || existing.state === 'refused') {
      return {
        status: 'invalid',
        nextStep: 'cancel',
        record: existing,
        message: `Intake "${existing.command.requestId}" is ${existing.state} (${existing.reason ?? 'unspecified'}); run --intake-cancel to clear.`,
      };
    }
    return {
      status: 'recorded',
      nextStep: 'inspect',
      record: existing,
      message: `Intake "${existing.command.requestId}" is settled (${existing.state}).`,
    };
  }
}
