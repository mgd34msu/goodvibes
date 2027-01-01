import { createHash, randomUUID } from 'node:crypto';
import type {
  CodemodeJournalEntry,
  CodemodeRunRecord,
  CodemodeRunStatus,
} from '@goodvibes/contracts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { isLongNumber, parseJsonExactly } from '@goodvibes/redaction';
import type { CodemodeToolCaller } from './sandbox-worker.ts';

// ---------------------------------------------------------------------------
// Codemode Replay Journal Port & Errors
// ---------------------------------------------------------------------------

export interface CreateCodemodeRunInput {
  readonly id?: string | undefined;
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly scriptHash: string;
  readonly code?: string | undefined;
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
  appendCodemodeJournalEntry(input: AppendCodemodeJournalEntryInput): CodemodeJournalEntry | Promise<CodemodeJournalEntry>;
  listCodemodeJournalEntries(
    runId: string,
  ): readonly CodemodeJournalEntry[] | Promise<readonly CodemodeJournalEntry[]>;
  completeCodemodeRun(
    runId: string,
    status?: Exclude<CodemodeRunStatus, 'running'>,
    completedAt?: number,
    sessionId?: string,
  ): CodemodeRunRecord | undefined | Promise<CodemodeRunRecord | undefined>;
  /** Its script goes on, and it is `running` again. */
  resumeCodemodeRun(runId: string, sessionId: string): void | Promise<void>;
  /** With what its calls answered. */
  deleteCodemodeRun(runId: string, sessionId: string): void | Promise<void>;
}

export type CodemodeReplayDivergenceKind =
  | 'missing-run'
  | 'script-hash-mismatch'
  | 'missing-call'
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
    if (isLongNumber(node)) return JSON.stringify(node.rawJSON);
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
// Envelope & Exposure/Taint Records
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
    parsed = parseJsonExactly(rawJson);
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
  readonly liveCallTool: CodemodeToolCaller;
  /** Aborted when the script is stopped, and the calls it waits for with it. */
  readonly signal?: AbortSignal | undefined;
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
  /** The script goes on only with another answer after the ones it has taken. */
  readonly scriptWaits: (answersTaken: number) => void;
  complete(status: Exclude<CodemodeRunStatus, 'running'>): Promise<CodemodeRunRecord | undefined>;
}

/**
 * Prepare a deterministic recording/replay controller for a `codemode` execution. Calls can run side by side: `seq` is the
 * number of a call in the order in which the script makes them, and `createdAt` rises with each answer it gets. A call that
 * a crash or a stop has cut off has no entry.
 * - Fresh run: creates a `codemode_runs` record and journals every tool result + exposure/taint delta.
 * - Replay run (`replayRunId`): serves the committed entries in the order in which the script got them, so that it makes
 *   the same calls again, fails closed (`CodemodeReplayDivergenceError`) when it doesn't, re-records `ExposureTracker` &
 *   `UntrustedContentLedger` entries on every replayed step, and makes the calls without an entry live once all are served.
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
    originalRunImmutable = existingRun.status === 'completed' || existingRun.status === 'failed';
    if (!originalRunImmutable) await options.journal.resumeCodemodeRun(runId, options.sessionId);
    for (const entry of await options.journal.listCodemodeJournalEntries(runId)) committedBySeq.set(entry.seq, entry);
  } else {
    const created = await options.journal.createCodemodeRun({
      ...(options.runId ? { id: options.runId } : {}),
      sessionId: options.sessionId,
      ...(options.turnId ? { turnId: options.turnId } : {}),
      scriptHash,
      code: options.code,
    });
    runId = created.id;
  }

  let activeWriteRunId = runId;
  let childRunForked = false;
  let nextSeq = 0;
  let replayedSteps = 0;
  let liveSteps = 0;
  let divergenceError: CodemodeReplayDivergenceError | undefined;
  let isOver = false;
  /** In the order in which the script got them. */
  const committed = [...committedBySeq.values()].sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
  let committedGiven = 0;
  /** Calls that go on once it is their turn in a replay, by their number. */
  const waiting = new Map<number, { readonly goOn: () => void; readonly fail: (err: Error) => void }>();
  let lastStoredAt = committed.at(-1)?.createdAt ?? 0;
  let storing: Promise<void> = Promise.resolve();
  let liveCalls = 0;
  /** What the session had read before, or while another call of the script was at work that has it in its entry. */
  let known = new Set<string>();

  const ensureWritableRunId = async (copyCommittedPrefix: boolean): Promise<string> => {
    if (!isReplay) return activeWriteRunId;
    if (!originalRunImmutable && !divergenceError) return activeWriteRunId;
    if (childRunForked) return activeWriteRunId;
    const child = await options.journal.createCodemodeRun({
      sessionId: options.sessionId,
      ...(options.turnId ? { turnId: options.turnId } : {}),
      scriptHash,
      code: options.code,
    });
    childRunForked = true;
    activeWriteRunId = child.id;
    if (copyCommittedPrefix) {
      for (const entry of committed) {
        await options.journal.appendCodemodeJournalEntry({ ...entry, runId: child.id, sessionId: options.sessionId });
      }
    }
    return activeWriteRunId;
  };

  /** One after the other: the script gets the answers in the order in which they are stored. */
  const store = (entry: Omit<AppendCodemodeJournalEntryInput, 'runId' | 'sessionId' | 'createdAt'>): Promise<void> => {
    const stored = storing.then(async () => {
      if (isOver) return;
      const targetRunId = await ensureWritableRunId(true);
      lastStoredAt = Math.max(lastStoredAt + 1, Date.now());
      await options.journal.appendCodemodeJournalEntry({ ...entry, runId: targetRunId, sessionId: options.sessionId, createdAt: lastStoredAt });
    });
    storing = stored.catch(() => {});
    return stored;
  };

  const diverge = (error: CodemodeReplayDivergenceError): CodemodeReplayDivergenceError => {
    divergenceError = error;
    for (const call of waiting.values()) call.fail(error);
    waiting.clear();
    return error;
  };

  /** A committed answer is given when the script has made its call and has got all those before it. After the last one, the other calls go on. */
  const giveTurns = (): void => {
    for (let next = committed[committedGiven]; next && waiting.has(next.seq); next = committed[committedGiven]) {
      committedGiven += 1;
      waiting.get(next.seq)?.goOn();
      waiting.delete(next.seq);
    }
    if (committedGiven < committed.length) return;
    for (const call of waiting.values()) call.goOn();
    waiting.clear();
  };

  const waitForTurn = (seq: number): Promise<void> => new Promise((goOn, fail) => {
    waiting.set(seq, { goOn, fail });
    // Once this call is waited for like the others, so that they go on in the order in which they are told to.
    queueMicrotask(giveTurns);
  });

  const giveCommitted = (entry: CodemodeJournalEntry): unknown => {
    const envelope = parseJournalEnvelope(runId, entry.seq, entry.resultJson);

    // Re-record monotonic exposure & taint entries for every replayed step BEFORE returning/throwing
    for (const exp of parseExposureFlags(entry.exposureFlagsJson)) {
      options.exposure?.record(options.sessionId, exp.surface, exp.origin);
    }
    for (const taint of parseTaintEntries(entry.taintEntriesJson)) {
      options.taintLedger?.recordRead(options.sessionId, taint.surface, taint.origin, taint.text);
    }

    replayedSteps += 1;
    if (!envelope.ok) {
      throw new Error(envelope.error);
    }
    return envelope.value;
  };

  const exposuresNow = (): readonly RecordedExposureFlag[] => options.exposure?.get(options.sessionId) ?? [];
  const taintsNow = (): readonly (RecordedTaintEntry & { readonly id: string })[] => options.taintLedger?.getSources(options.sessionId) ?? [];
  const keyOf = (exposure: RecordedExposureFlag): string => `${exposure.surface}\0${exposure.origin}`;
  const isNew = (key: string): boolean => {
    if (known.has(key)) return false;
    known.add(key);
    return true;
  };

  const callLive = async (seq: number, name: string, args: Record<string, unknown>, argsHash: string): Promise<unknown> => {
    if (liveCalls === 0) known = new Set([...exposuresNow().map(keyOf), ...taintsNow().map(({ id }) => id)]);
    liveCalls += 1;
    let envelope: JournalResultEnvelope;
    try {
      envelope = { ok: true, value: await options.liveCallTool(name, args) };
    } catch (err) {
      envelope = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    liveCalls -= 1;
    // It was cut off, and is made again when the script goes on.
    if (!envelope.ok && options.signal?.aborted) throw new Error(envelope.error);

    const newExposures: RecordedExposureFlag[] = exposuresNow()
      .filter((e) => isNew(keyOf(e)))
      .map((e) => ({ surface: e.surface, origin: e.origin }));
    const newTaints: RecordedTaintEntry[] = taintsNow()
      .filter((s) => isNew(s.id))
      .map((s) => ({ surface: s.surface, origin: s.origin, text: s.text }));

    await store({
      seq,
      toolName: name,
      argsHash,
      resultJson: JSON.stringify(envelope),
      ...(newExposures.length > 0 ? { exposureFlagsJson: JSON.stringify(newExposures) } : {}),
      ...(newTaints.length > 0 ? { taintEntriesJson: JSON.stringify(newTaints) } : {}),
    });

    liveSteps += 1;
    if (!envelope.ok) {
      throw new Error(envelope.error);
    }
    return envelope.value;
  };

  const callTool: CodemodeToolCaller = async (name, args) => {
    if (divergenceError) {
      throw divergenceError;
    }
    const seq = nextSeq;
    nextSeq += 1;
    const argsHash = hashCodemodeArgs(args);

    const entry = committedBySeq.get(seq);
    if (entry && entry.toolName !== name) {
      throw diverge(new CodemodeReplayDivergenceError({
        kind: 'tool-name-mismatch',
        runId,
        seq,
        expectedToolName: entry.toolName,
        actualToolName: name,
        expectedArgsHash: entry.argsHash,
        actualArgsHash: argsHash,
        message: `Codemode replay divergence at seq ${seq} for run "${runId}": expected tool "${entry.toolName}", got "${name}".`,
      }));
    }
    if (entry && entry.argsHash !== argsHash) {
      throw diverge(new CodemodeReplayDivergenceError({
        kind: 'args-hash-mismatch',
        runId,
        seq,
        expectedToolName: entry.toolName,
        actualToolName: name,
        expectedArgsHash: entry.argsHash,
        actualArgsHash: argsHash,
        message: `Codemode replay divergence at seq ${seq} for run "${runId}" (${name}): argument hash mismatch (expected ${entry.argsHash.slice(0, 12)}, got ${argsHash.slice(0, 12)}).`,
      }));
    }
    if (committedGiven < committed.length) await waitForTurn(seq);
    return entry ? giveCommitted(entry) : callLive(seq, name, args, argsHash);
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
    scriptWaits: (answersTaken) => {
      const next = committed[committedGiven];
      if (!next || divergenceError || answersTaken < committedGiven || waiting.has(next.seq)) return;
      diverge(new CodemodeReplayDivergenceError({
        kind: 'missing-call',
        runId,
        seq: next.seq,
        expectedToolName: next.toolName,
        expectedArgsHash: next.argsHash,
        message: `Codemode replay divergence at seq ${next.seq} for run "${runId}": expected tool "${next.toolName}", but the script did not call it.`,
      }));
    },
    complete: async (status) => {
      isOver = true;
      await storing;
      if (isReplay && (divergenceError !== undefined || (originalRunImmutable && !childRunForked))) {
        if (divergenceError !== undefined) {
          // Another script can still go on with it.
          if (!originalRunImmutable) await options.journal.completeCodemodeRun(runId, 'suspended', undefined, options.sessionId);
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

  appendCodemodeJournalEntry(input: AppendCodemodeJournalEntryInput): CodemodeJournalEntry {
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
      resultJson: input.resultJson,
      ...(input.exposureFlagsJson !== undefined ? { exposureFlagsJson: input.exposureFlagsJson } : {}),
      ...(input.taintEntriesJson !== undefined ? { taintEntriesJson: input.taintEntriesJson } : {}),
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

  resumeCodemodeRun(runId: string, sessionId: string): void {
    const run = this.runs.get(runId);
    if (run?.sessionId === sessionId) this.runs.set(runId, { ...run, status: 'running', completedAt: undefined });
  }

  deleteCodemodeRun(runId: string, sessionId: string): void {
    if (this.runs.get(runId)?.sessionId !== sessionId) return;
    this.runs.delete(runId);
    this.entriesByRun.delete(runId);
  }
}
