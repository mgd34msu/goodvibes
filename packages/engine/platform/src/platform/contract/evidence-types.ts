/**
 * Shared types, compatibility constants, reading rules, and basic assembly helpers for unit evidence.
 */
import type { JsonValue } from '@goodvibes/judgment';
import type { CompletionReport } from '../agents/completion-report.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { ToolResult } from '../types/tools.js';
import type { ClaimVerificationResult } from './claims.js';
import type { ContractConfigReader } from './config.js';
import type { QualityGateResult } from './gates.js';
import type { ContractUnit } from './types.js';

// Kept as compatibility exports; evidence collection no longer discards content.
/** @deprecated No application evidence budget. Provider context limits apply. */
export const EVIDENCE_TOKEN_BUDGET = Number.POSITIVE_INFINITY;
/** @deprecated Full output is retained. */
export const OUTPUT_CAP_CHARS = Number.POSITIVE_INFINITY;
/** @deprecated Full gate output is retained. */
export const GATE_OUTPUT_CAP_CHARS = Number.POSITIVE_INFINITY;
/** @deprecated Full diffs are retained. */
export const DIFF_FILE_CAP_CHARS = Number.POSITIVE_INFINITY;
/** @deprecated Full command output is retained. */
export const COMMAND_HEAD_LINES = Number.POSITIVE_INFINITY;
/** @deprecated Full command lines are retained. */
export const COMMAND_LINE_CAP_CHARS = Number.POSITIVE_INFINITY;
/** @deprecated All commands are retained. */
export const MAX_COMMANDS = Number.POSITIVE_INFINITY;
/** @deprecated All paths are retained. */
export const MAX_LISTED_PATHS = Number.POSITIVE_INFINITY;

// ── Shapes ────────────────────────────────────────────────────────────────────

/** One turn of a contract-bound agent, as the turn-end hook sees it (design 4.1). */
export interface ContractTurnRecord {
  readonly turn: number;
  readonly toolCalls: readonly { readonly name: string; readonly arguments: Record<string, unknown> }[];
  /** One result per tool call, in the same order. */
  readonly results: readonly ToolResult[];
  readonly assistantText: string;
}

export interface EvidenceCommand {
  readonly command: string;
  readonly success: boolean;
  /** Complete command output. */
  readonly head: string;
}

/** One observed execution, identified by its host agent and tool result. */
export interface CommandExecutionReceipt extends EvidenceCommand {
  readonly agentId: string;
  readonly turn: number;
  readonly callIndex: number;
  readonly callId: string;
}

/** One changed path and its full diff (or text, for a new file or outside git). */
export interface FileChange {
  readonly path: string;
  readonly diff: string;
}

/** Captured read scope and selected returned text; scope alone proves no review quality. */
export interface SourceReadEvidence {
  readonly path: string;
  readonly returnedRanges: readonly string[];
  readonly returnedLines: number;
  /** Actual returned text of a declared reference input, when needed by a read-only unit. */
  readonly returnedContent?: string;
  readonly contentKind?: 'declared-reference' | 'cited-source';
}

export interface UnitEvidence {
  readonly orchestration?: JsonValue;
  readonly sourceReads?: readonly SourceReadEvidence[];
  /** record.fullOutput at completion; the last assistant text mid-run. */
  readonly output: string;
  readonly changedPaths: readonly string[];
  /** Complete collected evidence. */
  readonly diff: string;
  /** Paths whose diff did not fit. */
  readonly omitted: readonly string[];
  readonly claims?: ClaimVerificationResult | undefined;
  readonly gates?: readonly QualityGateResult[] | undefined;
  readonly commands: readonly EvidenceCommand[];
}

/** Evidence before trimming. */
export interface RawUnitEvidence {
  readonly orchestration?: JsonValue;
  readonly sourceReads?: readonly SourceReadEvidence[];
  readonly output: string;
  readonly changes: readonly FileChange[];
  readonly claims?: ClaimVerificationResult | undefined;
  readonly gates?: readonly QualityGateResult[] | undefined;
  readonly commands: readonly EvidenceCommand[];
}

/**
 * A unit's reads, folded as each turn arrives: every returned row once, by
 * file and line. The raw turn (its tool arguments and complete results) is not
 * kept, so memory follows the distinct lines read, not the number of turns,
 * and a check reads these rows instead of re-parsing every earlier turn.
 */
export type FoldedReads = Map<string, Map<number, string>>;

/** Where one unit's evidence comes from. */
export interface UnitEvidenceSources {
  readonly ownerEvidence?: JsonValue | undefined;
  /** The final output at completion; the last assistant text mid-run. */
  readonly output: string;
  /** The unit's reads, folded from every turn its agents reported (`foldTurnReads`). */
  readonly reads: FoldedReads;
  /** The paths the unit's `write` and `edit` calls named, folded from every turn (`foldWrittenPaths`). */
  readonly writtenPaths: ReadonlySet<string>;
  /** The unit's worktree path, or the project root in shared mode. */
  readonly cwd: string;
  readonly configManager: ContractConfigReader;
  readonly signal?: AbortSignal | undefined;
  readonly runtimeBus: RuntimeEventBus;
  /**
   * The completion report the agent's output ends with, null when it gave none.
   * A check at completion parses it from `output`; a check after a restart reads
   * the one stored on the unit, since `output` is then capped head and tail.
   */
  readonly report: CompletionReport | null;
  /** Whether the unit's plan role has it change files (`unitMustWrite`), which decides whether its claims are checked. */
  readonly mustWrite: boolean;
  /** When given, only these changed paths are evidence (a unit's re-check after a planned fix). */
  readonly paths?: ReadonlySet<string> | null | undefined;
}

/** A check request's state: one object of named JSON values. */
export type CheckState = { [key: string]: JsonValue };

/**
 * How the rows of a check state are read, stated once per request rather than
 * on every row.
 */
export const CHECK_READING_RULES: JsonValue = {
  requirements: 'requirements: actual host-owned requirements referenced by this unit acceptance check, including transitive references. They resolve requirement ids; they do not expand this unit into the whole contract or approve its work. Judge the assigned unit goal and criteria against their referenced obligations and actual evidence.',
  currentFiles: 'read-current-file rows: a native read from the original current physical tree, with text when requested and representable. The observation ID labels this owner\'s latest observed physical file version; it proves neither byte equality nor semantic correctness, worker inspection, execution or native approval. A row with success false means the file\'s identity could not be established.',
  retainedCommandReceipts: 'retained-command-receipt-index rows: actual receipt identity and available child exit status retained; the command is outside the assigned dependency closure and its execution id is not referenced by this candidate. Command/result bodies remain unchanged at bodySource in their original native record and are not supplied in this check view. Metadata or a prior pass does not prove an unshown command body, purpose or asserted verification result. Declared dependency or explicitly execution-id-referenced receipts are supplied in full.',
  gates: 'gate rows: process success and assertion verification are separate observations. Unverified required checks leave acceptance open; a skipped check proves no behavior. A command-exit completion means the configured command completed with this exit code; it establishes no assertion count or test coverage.',
};

/** A path list for the state: at most MAX_LISTED_PATHS, then a count of the rest. */
export function listedPaths(paths: readonly string[]): string[] {
  if (paths.length <= MAX_LISTED_PATHS) return [...paths];
  return [...paths.slice(0, MAX_LISTED_PATHS), `(+${paths.length - MAX_LISTED_PATHS} more)`];
}

// ── Trimming (design 4.3) ─────────────────────────────────────────────────────

/** The head and tail of `text` within `cap` characters, with the cut stated. */
export function headAndTail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const keep = Math.floor(cap / 2);
  return `${text.slice(0, keep)}\n[... ${text.length - 2 * keep} characters omitted ...]\n${text.slice(text.length - keep)}`;
}

/** The last `cap` characters of `text`, with the cut stated. */
export function tail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `[... ${text.length - cap} characters omitted ...]\n${text.slice(text.length - cap)}`;
}

/** Changes in fill order: the unit's `files` in their listed order, then the rest smallest first. */
function fillOrder(changes: readonly FileChange[], files: readonly string[]): FileChange[] {
  const rank = (path: string): number => {
    const index = files.indexOf(path);
    return index === -1 ? files.length : index;
  };
  return [...changes].sort((a, b) => rank(a.path) - rank(b.path) || a.diff.length - b.diff.length);
}

/** Assemble complete evidence without per-file, command, output or total cuts. */
export function trimEvidence(raw: RawUnitEvidence, unit: Pick<ContractUnit, 'goal' | 'brief' | 'files'>): UnitEvidence {
  return {
    ...(raw.orchestration === undefined ? {} : { orchestration: raw.orchestration }),
    ...(raw.sourceReads?.length ? { sourceReads: raw.sourceReads } : {}),
    output: raw.output,
    changedPaths: raw.changes.map(change => change.path),
    diff: fillOrder(raw.changes, unit.files).map(change => change.diff).join('\n\n'),
    omitted: [],
    ...(raw.claims === undefined ? {} : { claims: raw.claims }),
    ...(raw.gates === undefined ? {} : { gates: raw.gates }),
    commands: raw.commands,
  };
}
