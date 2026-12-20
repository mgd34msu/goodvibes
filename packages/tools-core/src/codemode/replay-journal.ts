import { createHash, randomUUID } from 'node:crypto';
import type {
  CodemodeJournalEntry,
  CodemodeRunRecord,
  CodemodeRunStatus,
} from '@goodvibes/contracts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import type { CodemodeToolCaller } from './sandbox-worker.ts';

// ---------------------------------------------------------------------------
// Codemode Replay Journal Port & Errors
// ---------------------------------------------------------------------------

export interface CreateCodemodeRunInput {
  readonly id?: string | undefined;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly scriptHash: string;
  readonly createdAt?: number | undefined;
}

export interface AppendCodemodeJournalEntryInput {
  readonly runId: string;
  readonly sessionId?: string | undefined;
  readonly seq: number;
  readonly toolName: string;
  readonly argsHash: string;
  readonly resultJson: string;
  readonly exposureFlagsJson?: string | undefined;
  readonly taintEntriesJson?: string | undefined;
  readonly createdAt?: number | undefined;
}

/**
 * Storage port for deterministic `codemode` crash replay.
 * Structurally compatible with `@goodvibes/kernel`'s `EventSink` (`CodemodeJournalStore`).
 */
export interface CodemodeJournalPort {
  createCodemodeRun(input: CreateCodemodeRunInput): CodemodeRunRecord | Promise<CodemodeRunRecord>;
  getCodemodeRun(runId: string): CodemodeRunRecord | undefined | Promise<CodemodeRunRecord | undefined>;
  appendCodemodeJournalEntry(
    input: AppendCodemodeJournalEntryInput,
    secretValues?: readonly string[],
  ): CodemodeJournalEntry | Promise<CodemodeJournalEntry>;
  listCodemodeJournalEntries(
    runId: string,
  ): readonly CodemodeJournalEntry[] | Promise<readonly CodemodeJournalEntry[]>;
  completeCodemodeRun(
    runId: string,
    status?: Exclude<CodemodeRunStatus, 'running'>,
    completedAt?: number,
    sessionId?: string,
  ): CodemodeRunRecord | undefined | Promise<CodemodeRunRecord | undefined>;
}

export type CodemodeReplayDivergenceKind =
  | 'missing-run'
  | 'script-hash-mismatch'
  | 'sequence-gap'
  | 'tool-name-mismatch'
  | 'args-hash-mismatch'
  | 'corrupt-entry';

export class CodemodeReplayDivergenceError extends Error {
  readonly kind: CodemodeReplayDivergenceKind;
  readonly runId: string;
  readonly seq: number;
  readonly expectedToolName?: string | undefined;
  readonly actualToolName?: string | undefined;
  readonly expectedArgsHash?: string | undefined;
  readonly actualArgsHash?: string | undefined;

  constructor(params: {
    readonly kind: CodemodeReplayDivergenceKind;
    readonly runId: string;
    readonly seq: number;
    readonly message: string;
    readonly expectedToolName?: string | undefined;
    readonly actualToolName?: string | undefined;
    readonly expectedArgsHash?: string | undefined;
    readonly actualArgsHash?: string | undefined;
  }) {
    super(params.message);
    this.name = 'CodemodeReplayDivergenceError';
    this.kind = params.kind;
    this.runId = params.runId;
    this.seq = params.seq;
    this.expectedToolName = params.expectedToolName;
    this.actualToolName = params.actualToolName;
    this.expectedArgsHash = params.expectedArgsHash;
    this.actualArgsHash = params.actualArgsHash;
  }
}

// ---------------------------------------------------------------------------
// Canonical Hashing & Serialization Helpers
// ---------------------------------------------------------------------------

/** Deterministic canonical JSON stringification with sorted object keys. */
export function canonicalJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  const encode = (node: unknown): string => {
    if (node === null || node === undefined) return 'null';
    if (typeof node === 'boolean' || typeof node === 'number') {
      return Number.isFinite(node) || typeof node === 'boolean' ? JSON.stringify(node) : 'null';
    }
    if (typeof node === 'bigint') return JSON.stringify(node.toString());
    if (typeof node === 'string') return JSON.stringify(node);
    if (typeof node !== 'object') return 'null';
    if (seen.has(node)) {
      throw new Error('Cannot canonically serialize circular object for codemode journal');
    }
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        return `[${node.map((item) => encode(item)).join(',')}]`;
      }
      const rec = node as Record<string, unknown>;
      const keys = Object.keys(rec)
        .filter((k) => rec[k] !== undefined && k !== '__proto__' && k !== 'constructor' && k !== 'prototype')
        .sort();
      const parts = keys.map((k) => `${JSON.stringify(k)}:${encode(rec[k])}`);
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(node);
    }
  };
  return encode(value);
}

export function hashCodemodeArgs(args: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJsonStringify(args)).digest('hex');
}

export function hashCodemodeScript(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

// ---------------------------------------------------------------------------
// Redacted Envelope & Exposure/Taint Records
// ---------------------------------------------------------------------------

interface RecordedExposureFlag {
  readonly surface: string;
  readonly origin: string;
}

interface RecordedTaintEntry {
  readonly surface: string;
  readonly origin: string;
  readonly text: string;
}

type JournalResultEnvelope =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

function redactUnknownValue(value: unknown, secretValues?: readonly string[], depth = 0): unknown {
  if (depth > 24 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactLocalText(value, secretValues);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknownValue(item, secretValues, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = redactUnknownValue(v, secretValues, depth + 1);
    }
    return out;
  }
  return redactLocalText(String(value), secretValues);
}

function parseExposureFlags(json: string | undefined): readonly RecordedExposureFlag[] {
  if (!json) return [];
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) return [];
  const out: RecordedExposureFlag[] = [];
  for (const item of parsed) {
    if (
      item
      && typeof item === 'object'
      && !Array.isArray(item)
      && typeof (item as Record<string, unknown>)['surface'] === 'string'
      && typeof (item as Record<string, unknown>)['origin'] === 'string'
    ) {
      out.push({
        surface: (item as Record<string, unknown>)['surface'] as string,
        origin: (item as Record<string, unknown>)['origin'] as string,
      });
    }
  }
  return out;
}

function parseTaintEntries(json: string | undefined): readonly RecordedTaintEntry[] {
  if (!json) return [];
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed)) return [];
  const out: RecordedTaintEntry[] = [];
  for (const item of parsed) {
    if (
      item
      && typeof item === 'object'
      && !Array.isArray(item)
      && typeof (item as Record<string, unknown>)['surface'] === 'string'
      && typeof (item as Record<string, unknown>)['origin'] === 'string'
      && typeof (item as Record<string, unknown>)['text'] === 'string'
    ) {
      out.push({
        surface: (item as Record<string, unknown>)['surface'] as string,
        origin: (item as Record<string, unknown>)['origin'] as string,
        text: (item as Record<string, unknown>)['text'] as string,
      });
    }
  }
  return out;
}

function parseJournalEnvelope(runId: string, seq: number, rawJson: string): JournalResultEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new CodemodeReplayDivergenceError({
      kind: 'corrupt-entry',
      runId,
      seq,
      message: `Codemode replay failed closed: journal entry #${seq} for run "${runId}" is not valid JSON.`,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CodemodeReplayDivergenceError({
      kind: 'corrupt-entry',
      runId,
      seq,
      message: `Codemode replay failed closed: journal entry #${seq} for run "${runId}" has invalid envelope.`,
    });
  }
  const rec = parsed as Record<string, unknown>;
  if (rec['ok'] === true) {
    return { ok: true, value: rec['value'] };
  }
  if (rec['ok'] === false && typeof rec['error'] === 'string') {
    return { ok: false, error: rec['error'] };
  }
  throw new CodemodeReplayDivergenceError({
    kind: 'corrupt-entry',
    runId,
    seq,
    message: `Codemode replay failed closed: journal entry #${seq} for run "${runId}" is missing ok/error fields.`,
  });
}

// ---------------------------------------------------------------------------
// Deterministic Replay Controller
// ---------------------------------------------------------------------------

export interface CodemodeReplayControllerOptions {
  readonly journal: CodemodeJournalPort;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly code: string;
  /** Optional explicit run ID for a fresh run. */
  readonly runId?: string | undefined;
  /** Existing run ID to deterministically replay from seq 0 before resuming live execution. */
  readonly replayRunId?: string | undefined;
  /** Require scriptHash to match the recorded run on replay (default true). */
  readonly strictScriptHash?: boolean | undefined;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly liveCallTool: CodemodeToolCaller;
}

export interface CodemodeReplayController {
  readonly runId: string;
  readonly scriptHash: string;
  readonly isReplay: boolean;
  readonly committedCount: number;
  readonly callTool: CodemodeToolCaller;
  getReplayedSteps(): number;
  getLiveSteps(): number;
  getDivergenceError(): CodemodeReplayDivergenceError | undefined;
  complete(status: Exclude<CodemodeRunStatus, 'running'>): Promise<CodemodeRunRecord | undefined>;
}

/**
 * Prepare a deterministic recording/replay controller for a `codemode` execution:
 * - Fresh run: creates a `codemode_runs` record and journals every redacted tool result +
 *   exposure/taint delta sequentially by `seq`.
 * - Replay run (`replayRunId`): serves committed redacted entries sequentially by `seq`,
 *   fails closed (`CodemodeReplayDivergenceError`) on any `toolName` or `argsHash` mismatch,
 *   re-records `ExposureTracker` & `UntrustedContentLedger` entries on every replayed step,
 *   and transitions seamlessly to live tool execution at the first uncommitted `seq`.
 */
export async function createCodemodeReplayController(
  options: CodemodeReplayControllerOptions,
): Promise<CodemodeReplayController> {
  const scriptHash = hashCodemodeScript(options.code);
  const isReplay = Boolean(options.replayRunId);
  let runId: string;
  let originalRunImmutable = false;
  const committedBySeq = new Map<number, CodemodeJournalEntry>();

  if (options.replayRunId) {
    const existingRun = await options.journal.getCodemodeRun(options.replayRunId);
    if (!existingRun || existingRun.sessionId !== options.sessionId) {
      throw new CodemodeReplayDivergenceError({
        kind: 'missing-run',
        runId: options.replayRunId,
        seq: 0,
        message: `Codemode replay failed closed: run "${options.replayRunId}" not found for this session.`,
      });
    }
    if (options.strictScriptHash !== false && existingRun.scriptHash !== scriptHash) {
      throw new CodemodeReplayDivergenceError({
        kind: 'script-hash-mismatch',
        runId: existingRun.id,
        seq: 0,
        message: `Codemode replay failed closed: script hash mismatch for run "${existingRun.id}" (expected ${existingRun.scriptHash.slice(0, 12)}, got ${scriptHash.slice(0, 12)}).`,
      });
    }
    runId = existingRun.id;
    originalRunImmutable = existingRun.status !== 'running';
    const entries = [...(await options.journal.listCodemodeJournalEntries(runId))].sort((a, b) => a.seq - b.seq);
    for (let expectedSeq = 0; expectedSeq < entries.length; expectedSeq += 1) {
      const entry = entries[expectedSeq]!;
      if (entry.seq !== expectedSeq) {
        throw new CodemodeReplayDivergenceError({
          kind: 'sequence-gap',
          runId,
          seq: expectedSeq,
          message: `Codemode replay failed closed: journal sequence gap at seq ${expectedSeq} (found ${entry.seq}) for run "${runId}".`,
        });
      }
      committedBySeq.set(entry.seq, entry);
    }
  } else {
    const created = await options.journal.createCodemodeRun({
      ...(options.runId ? { id: options.runId } : {}),
      sessionId: options.sessionId,
      ...(options.turnId ? { turnId: options.turnId } : {}),
      scriptHash,
    });
    runId = created.id;
  }

  let activeWriteRunId = runId;
  let childRunForked = false;
  let nextSeq = 0;
  let replayedSteps = 0;
  let liveSteps = 0;
  let divergenceError: CodemodeReplayDivergenceError | undefined;
  let executionQueue: Promise<void> = Promise.resolve();

  const ensureWritableRunId = async (copyCommittedPrefix: boolean): Promise<string> => {
    if (!isReplay) return activeWriteRunId;
    if (!originalRunImmutable && !divergenceError) return activeWriteRunId;
    if (childRunForked) return activeWriteRunId;
    const child = await options.journal.createCodemodeRun({
      sessionId: options.sessionId,
      ...(options.turnId ? { turnId: options.turnId } : {}),
      scriptHash,
    });
    childRunForked = true;
    activeWriteRunId = child.id;
    if (copyCommittedPrefix) {
      const extraSecrets = options.secretValuesProvider?.();
      for (let i = 0; i < committedBySeq.size; i += 1) {
        const entry = committedBySeq.get(i);
        if (!entry) break;
        await options.journal.appendCodemodeJournalEntry(
          {
            runId: child.id,
            sessionId: options.sessionId,
            seq: entry.seq,
            toolName: entry.toolName,
            argsHash: entry.argsHash,
            resultJson: entry.resultJson,
            ...(entry.exposureFlagsJson !== undefined ? { exposureFlagsJson: entry.exposureFlagsJson } : {}),
            ...(entry.taintEntriesJson !== undefined ? { taintEntriesJson: entry.taintEntriesJson } : {}),
          },
          extraSecrets,
        );
      }
    }
    return activeWriteRunId;
  };

  const executeSerializedCall: CodemodeToolCaller = async (name, args) => {
    if (divergenceError) {
      throw divergenceError;
    }
    const seq = nextSeq;
    nextSeq += 1;
    const argsHash = hashCodemodeArgs(args);

    const committed = committedBySeq.get(seq);
    if (committed !== undefined) {
      if (committed.toolName !== name) {
        divergenceError = new CodemodeReplayDivergenceError({
          kind: 'tool-name-mismatch',
          runId,
          seq,
          expectedToolName: committed.toolName,
          actualToolName: name,
          expectedArgsHash: committed.argsHash,
          actualArgsHash: argsHash,
          message: `Codemode replay divergence at seq ${seq} for run "${runId}": expected tool "${committed.toolName}", got "${name}".`,
        });
        throw divergenceError;
      }
      if (committed.argsHash !== argsHash) {
        divergenceError = new CodemodeReplayDivergenceError({
          kind: 'args-hash-mismatch',
          runId,
          seq,
          expectedToolName: committed.toolName,
          actualToolName: name,
          expectedArgsHash: committed.argsHash,
          actualArgsHash: argsHash,
          message: `Codemode replay divergence at seq ${seq} for run "${runId}" (${name}): argument hash mismatch (expected ${committed.argsHash.slice(0, 12)}, got ${argsHash.slice(0, 12)}).`,
        });
        throw divergenceError;
      }

      const envelope = parseJournalEnvelope(runId, seq, committed.resultJson);

      // Re-record monotonic exposure & taint entries for every replayed step BEFORE returning/throwing
      for (const exp of parseExposureFlags(committed.exposureFlagsJson)) {
        options.exposure?.record(options.sessionId, exp.surface, exp.origin);
      }
      for (const taint of parseTaintEntries(committed.taintEntriesJson)) {
        options.taintLedger?.recordRead(options.sessionId, taint.surface, taint.origin, taint.text);
      }

      replayedSteps += 1;
      if (!envelope.ok) {
        throw new Error(envelope.error);
      }
      return envelope.value;
    }

    // Live execution (first uncommitted seq or fresh run) — serialized so exposure/taint
    // deltas and seq commits never interleave or create gaps under Promise.all.
    const beforeExposures = new Set(
      (options.exposure?.get(options.sessionId) ?? []).map((e) => `${e.surface}\0${e.origin}`),
    );
    const beforeTaintIds = new Set(
      (options.taintLedger?.getSources(options.sessionId) ?? []).map((s) => s.id),
    );

    let liveOk = true;
    let liveValue: unknown;
    let liveErrorMsg = '';
    try {
      liveValue = await options.liveCallTool(name, args);
    } catch (err) {
      liveOk = false;
      liveErrorMsg = err instanceof Error ? err.message : String(err);
    }

    const extraSecrets = options.secretValuesProvider?.();
    const newExposures: RecordedExposureFlag[] = (options.exposure?.get(options.sessionId) ?? [])
      .filter((e) => !beforeExposures.has(`${e.surface}\0${e.origin}`))
      .map((e) => ({
        surface: redactLocalText(e.surface, extraSecrets),
        origin: redactLocalText(e.origin, extraSecrets),
      }));
    const newTaints: RecordedTaintEntry[] = (options.taintLedger?.getSources(options.sessionId) ?? [])
      .filter((s) => !beforeTaintIds.has(s.id))
      .map((s) => ({
        surface: redactLocalText(s.surface, extraSecrets),
        origin: redactLocalText(s.origin, extraSecrets),
        text: redactLocalText(s.text, extraSecrets),
      }));

    const safeEnvelope: JournalResultEnvelope = liveOk
      ? { ok: true, value: redactUnknownValue(liveValue, extraSecrets) }
      : { ok: false, error: redactLocalText(liveErrorMsg, extraSecrets) };

    const redactedResultJson = redactLocalText(JSON.stringify(safeEnvelope), extraSecrets);
    const exposureFlagsJson = newExposures.length > 0 ? JSON.stringify(newExposures) : undefined;
    const taintEntriesJson = newTaints.length > 0 ? redactLocalText(JSON.stringify(newTaints), extraSecrets) : undefined;
    const targetRunId = await ensureWritableRunId(true);

    await options.journal.appendCodemodeJournalEntry(
      {
        runId: targetRunId,
        sessionId: options.sessionId,
        seq,
        toolName: name,
        argsHash,
        resultJson: redactedResultJson,
        ...(exposureFlagsJson !== undefined ? { exposureFlagsJson } : {}),
        ...(taintEntriesJson !== undefined ? { taintEntriesJson } : {}),
      },
      extraSecrets,
    );

    liveSteps += 1;
    if (!safeEnvelope.ok) {
      throw new Error(safeEnvelope.error);
    }
    return safeEnvelope.value;
  };

  const callTool: CodemodeToolCaller = async (name, args) => {
    let release!: () => void;
    const prev = executionQueue;
    executionQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await executeSerializedCall(name, args);
    } finally {
      release();
    }
  };

  return {
    get runId() {
      return activeWriteRunId;
    },
    scriptHash,
    isReplay,
    committedCount: committedBySeq.size,
    callTool,
    getReplayedSteps: () => replayedSteps,
    getLiveSteps: () => liveSteps,
    getDivergenceError: () => divergenceError,
    complete: async (status) => {
      if (isReplay && (divergenceError !== undefined || (originalRunImmutable && !childRunForked))) {
        if (divergenceError !== undefined) {
          const childId = await ensureWritableRunId(false);
          return options.journal.completeCodemodeRun(childId, status, undefined, options.sessionId);
        }
        return options.journal.getCodemodeRun(runId);
      }
      return options.journal.completeCodemodeRun(activeWriteRunId, status, undefined, options.sessionId);
    },
  };
}

// ---------------------------------------------------------------------------
// In-Memory Reference Implementation (for standalone / unit tests)
// ---------------------------------------------------------------------------

export class InMemoryCodemodeJournal implements CodemodeJournalPort {
  private readonly runs = new Map<string, CodemodeRunRecord>();
  private readonly entriesByRun = new Map<string, CodemodeJournalEntry[]>();

  createCodemodeRun(input: CreateCodemodeRunInput): CodemodeRunRecord {
    const id = input.id?.trim() || `cm_${randomUUID().slice(0, 12)}`;
    const record: CodemodeRunRecord = {
      id,
      sessionId: input.sessionId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      scriptHash: input.scriptHash,
      status: 'running',
      createdAt: input.createdAt ?? Date.now(),
    };
    this.runs.set(id, record);
    this.entriesByRun.set(id, []);
    return record;
  }

  getCodemodeRun(runId: string): CodemodeRunRecord | undefined {
    return this.runs.get(runId);
  }

  appendCodemodeJournalEntry(
    input: AppendCodemodeJournalEntryInput,
    secretValues?: readonly string[],
  ): CodemodeJournalEntry {
    const run = this.runs.get(input.runId);
    const list = this.entriesByRun.get(input.runId);
    if (!run || !list) {
      throw new Error(`Unknown codemode run "${input.runId}"`);
    }
    if (input.sessionId !== undefined && run.sessionId !== input.sessionId) {
      throw new Error(`Codemode run "${input.runId}" does not belong to session "${input.sessionId}"`);
    }
    if (list.some((e) => e.seq === input.seq)) {
      throw new Error(`Duplicate codemode journal seq ${input.seq} for run "${input.runId}"`);
    }
    const entry: CodemodeJournalEntry = {
      runId: input.runId,
      seq: input.seq,
      toolName: input.toolName,
      argsHash: input.argsHash,
      resultJson: redactLocalText(input.resultJson, secretValues),
      ...(input.exposureFlagsJson !== undefined ? { exposureFlagsJson: input.exposureFlagsJson } : {}),
      ...(input.taintEntriesJson !== undefined ? { taintEntriesJson: redactLocalText(input.taintEntriesJson, secretValues) } : {}),
      createdAt: input.createdAt ?? Date.now(),
    };
    list.push(entry);
    return entry;
  }

  listCodemodeJournalEntries(runId: string): readonly CodemodeJournalEntry[] {
    return [...(this.entriesByRun.get(runId) ?? [])].sort((a, b) => a.seq - b.seq);
  }

  completeCodemodeRun(
    runId: string,
    status: Exclude<CodemodeRunStatus, 'running'> = 'completed',
    completedAt = Date.now(),
    sessionId?: string,
  ): CodemodeRunRecord | undefined {
    const existing = this.runs.get(runId);
    if (!existing) return undefined;
    if (sessionId !== undefined && existing.sessionId !== sessionId) {
      return undefined;
    }
    const updated: CodemodeRunRecord = {
      ...existing,
      status,
      completedAt,
    };
    this.runs.set(runId, updated);
    return updated;
  }
}
