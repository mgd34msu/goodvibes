import { joinPromptParts } from '@goodvibes/engine/terminal-shell/prompt-parts';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { runStoreFileUpdateSync, writeStoreFile } from './store-file.js';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import type { MemoryRecord, MemoryRegistry } from '@goodvibes/engine/platform/platform/state';
import { isMemoryForProject, memoryProjectOf } from '@goodvibes/engine/platform/platform/state';
import type { MemoryRecallSnapshot } from '@goodvibes/engine/platform/platform/runtime/memory-spine';
import type { ShellPathService } from '@goodvibes/engine/platform/platform/runtime/shell';
import type { AgentSkillSnapshot } from './skill-registry-types.js';
import type { CapabilityIndexReport } from './capability-types.js';
import { buildCapabilitySummaryPrompt } from './capability-summary-prompt.js';
import {
  formatReceiptJournal,
  readReceiptJournal,
  selectReceiptJournalSurvivors,
  type ReceiptJournalSurvivors,
} from './prompt-context-receipt-journal.js';
import {
  renderReviewedMemoryPrompt,
  type MemoryTurnRankingResult,
  describeMemoryPromptEligibility,
  isPromptActiveMemory,
  rankMemoryForTurn,
  relevanceBand,
  DEFAULT_LIMIT,
} from './memory-prompt.js';
import { AgentPersonaRegistry, buildActivePersonaPrompt, personaGivenToTurns, type AgentPersonaSnapshot } from './persona-registry.js';
import { buildProjectContextPrompt, discoverProjectContextFiles, type AgentProjectContextSnapshot } from './project-context-files.js';
import { AgentRoutineRegistry, type AgentRoutineSnapshot, ENABLED_ROUTINES_PROMPT_LIMIT, buildEnabledRoutinesPrompt, evaluateAgentRoutineReadiness, routineGivenToTurns } from './routine-registry.js';
import {
  AgentSkillRegistry,
  ENABLED_SKILLS_PROMPT_LIMIT,
  ENABLED_SKILL_BUNDLES_PROMPT_LIMIT,
  buildEnabledSkillsPrompt,
  skillStorePath,
  skillStoreUnreadableNotice,
  evaluateAgentSkillReadiness,
} from './skill-registry.js';
import { buildVibePrompt, discoverVibeFiles, type AgentVibeSnapshot } from './vibe-file.js';

export type PromptContextReceiptStatus = 'active' | 'attention' | 'empty' | 'unavailable';
export type PromptContextReceiptSource = 'turn' | 'follow_up' | 'manual';
export type PromptContextTurnOutcomeStatus = 'completed' | 'error' | 'cancelled';
export type PromptContextTurnTerminalEvent = 'TURN_COMPLETED' | 'TURN_ERROR' | 'TURN_CANCEL';

export interface PromptContextTurnOutcome {
  readonly turnId: string;
  readonly status: PromptContextTurnOutcomeStatus;
  readonly terminalEvent: PromptContextTurnTerminalEvent;
  readonly stopReason: string;
  readonly completedAt: number;
  readonly receiptIds: readonly string[];
  readonly detail?: string | undefined;
}

export interface PromptContextReceiptSegment {
  readonly id: string;
  readonly label: string;
  readonly order: number;
  readonly status: PromptContextReceiptStatus;
  readonly activeCount: number;
  readonly suppressedCount: number;
  readonly promptChars: number;
  readonly approxTokens: number;
  readonly selected?: readonly Record<string, unknown>[] | undefined;
  readonly suppressed?: readonly Record<string, unknown>[] | undefined;
  readonly note?: string | undefined;
}

export interface PromptContextReceiptDraft {
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly source: PromptContextReceiptSource;
  readonly provider: string;
  readonly model: string;
  readonly contextWindow: number;
  readonly promptChars: number;
  readonly approxPromptTokens: number;
  readonly activeRecords: number;
  readonly suppressedRecords: number;
  readonly segments: readonly PromptContextReceiptSegment[];
}

/** The memory ids a composed prompt injected, read from its receipt's memory segment. */
export function injectedMemoryIds(receipt: Pick<PromptContextReceiptDraft, 'segments'>): string[] {
  const selected = receipt.segments.find((entry) => entry.id === 'memory')?.selected ?? [];
  const ids: string[] = [];
  for (const entry of selected) {
    const id = entry.id;
    if (typeof id === 'string' && id.trim()) ids.push(id);
  }
  return ids;
}

export interface PromptContextReceipt extends PromptContextReceiptDraft {
  readonly receiptId: string;
  readonly createdAt: number;
  readonly sequence: number;
  readonly turnOutcome?: PromptContextTurnOutcome | undefined;
}

export interface RuntimePromptCompositionInput {
  readonly sessionId: string;
  readonly turnId?: string | null | undefined;
  readonly source?: PromptContextReceiptSource | undefined;
  readonly provider: string;
  readonly model: unknown;
  /** The window a source states, or null when unknown (a guess, or disproven by a larger accepted request). */
  readonly contextWindow: number | null;
  /** Exact guidance already read for this prompt operation. */
  readonly tierPrompt: string;
  readonly runtimePrompt: string;
  readonly operatorPolicy: string;
  readonly shellPaths: ShellPathService;
  readonly memoryRegistry: MemoryRegistry;
  /**
   * What the agent can actually do right now, resolved by the capability index.
   * Null when the index has not been resolved, the prompt then says the list
   * is unknown rather than implying the agent can do nothing.
   */
  readonly capabilityIndex?: CapabilityIndexReport | null | undefined;
  /** Whether this turn's tool registry has a tool; the capability rules name only tools it has (absent: every tool). */
  readonly hasTool?: ((name: string) => boolean) | undefined;
  /** The active turn's raw text (TURN_SUBMITTED's `prompt`), used only to rank the
   *  already-eligible memory set by relevance to this turn, see rankMemoryForTurn.
   *  Null/undefined when there is no active turn (e.g. a follow-up composition). */
  readonly turnText?: string | null | undefined;
  /**
   * Optional active upcoming-occasion prompt (from `occasions.pending`).
   * Placed into `dynamicSystemSuffix` alongside concise reminder-handling
   * guidance only when an occasion prompt is active, never on ordinary turns.
   */
  readonly activeOccasionPrompt?: string | null | undefined;
  /**
   * The memory spine's cached recall snapshot (platform 1.2.0 sync-recall seam), when the
   * caller has one to offer.
   *
   * Memory as it is when this turn's prompt is built. Rather than reading
   * `memoryRegistry.getAll()` directly (a frozen local snapshot that would silently miss
   * whatever the daemon wrote after this process last opened its own copy), the prompt
   * builder awaits `MemorySpineClient.refreshRecallSnapshot` before composing and passes
   * the resulting freshness-stamped `MemoryRecallSnapshot` in here. When
   * present, its `records` (captured with `{ recall: false }`, an unfiltered browse
   * set, matching the old `getAll()` semantics exactly) replace the direct registry
   * read, and its own honest `stale`/`mode`/`note` fields drive the 'memory' receipt
   * segment's note instead of the old blanket "client mode is always degraded" note.
   * `undefined` falls back to reading `memoryRegistry` directly (e.g. a caller that
   * has not wired the spine, or an existing test), the pre-1.2.0 behavior, unchanged.
   */
  readonly memoryRecallSnapshot?: MemoryRecallSnapshot | undefined;
}

/**
 * Count cap on the receipt journal, in memory AND on disk. 200 is far more than
 * the ~20 the receipt surfaces ever list, so "why did this turn look like that"
 * still finds its turn, while the journal stays a few hundred KB instead of a
 * transcript of every prompt this process ever composed.
 */
const RECEIPT_STORE_LIMIT = 200;
/**
 * Age TTL on the receipt journal. A receipt's value is diagnostic and decays fast
 *, nobody audits a prompt built three weeks ago, and receipt segments carry
 * prompt/context material we do not want lying around indefinitely. 14 days
 * covers "what happened last week". Applied WITH the cap: a record survives both.
 */
const RECEIPT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * Appends allowed before the journal is re-compacted mid-run, the file grows once
 * per turn, so a days-long session would otherwise only be bounded at the next
 * restart. 250 sits just above RECEIPT_STORE_LIMIT: between compactions the file
 * holds at most ~(cap + threshold) records, and the rewrite is paid once per 250
 * turns instead of per turn.
 */
const RECEIPT_COMPACT_AFTER_APPENDS = 250;
const OUTCOME_DETAIL_LIMIT = 240;

function approxTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function approxTokensForChars(chars: number): number {
  return Math.ceil(chars / 4);
}

function compactOutcomeDetail(value: string | undefined): string | undefined {
  const trimmed = value?.replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  return trimmed.length > OUTCOME_DETAIL_LIMIT ? `${trimmed.slice(0, OUTCOME_DETAIL_LIMIT - 3)}...` : trimmed;
}

/**
 * The honest freshness note for the 'memory' receipt segment, sourced from the
 * memory spine's own recall snapshot (see RuntimePromptCompositionInput.
 * memoryRecallSnapshot). Surfaced only when there is something worth flagging,
 * the snapshot came from a wire-adopted daemon (worth knowing regardless of
 * freshness, since the wire's own copy is what was captured, not this process's),
 * or the snapshot is stale (including "never yet captured", which the snapshot
 * itself always reports as stale). `undefined` for the boring common case (local
 * mode, freshly captured), matching the pre-1.2.0 note's "nothing to degrade"
 * behavior, or when the caller passed no snapshot at all.
 */
function memoryRecallSnapshotNote(snapshot: MemoryRecallSnapshot | undefined): string | undefined {
  if (!snapshot) return undefined;
  if (snapshot.mode !== 'client' && !snapshot.stale) return undefined;
  return snapshot.note;
}

/** Combines up to two optional short notes with a single separator; undefined when both are absent. */
function combineNotes(first: string | null | undefined, second: string | null | undefined): string | undefined {
  const parts = [first, second].map((part) => part?.trim()).filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(', also: ') : undefined;
}

function modelLabel(model: unknown): string {
  if (typeof model === 'string' && model.trim()) return model.trim();
  if (typeof model === 'object' && model !== null) {
    const candidate = model as { readonly registryKey?: unknown; readonly id?: unknown; readonly modelId?: unknown };
    for (const value of [candidate.registryKey, candidate.id, candidate.modelId]) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return 'unknown';
}

function statusFor(active: number, suppressed: number): PromptContextReceiptStatus {
  if (suppressed > 0) return 'attention';
  if (active > 0) return 'active';
  return 'empty';
}

function receiptSegment(
  input: Omit<PromptContextReceiptSegment, 'approxTokens'> & { readonly promptText?: string },
): PromptContextReceiptSegment {
  const promptChars = input.promptText?.length ?? input.promptChars;
  return {
    id: input.id,
    label: input.label,
    order: input.order,
    status: input.status,
    activeCount: input.activeCount,
    suppressedCount: input.suppressedCount,
    promptChars,
    approxTokens: input.promptText === undefined ? approxTokensForChars(promptChars) : approxTokens(input.promptText),
    ...(input.selected ? { selected: input.selected } : {}),
    ...(input.suppressed ? { suppressed: input.suppressed } : {}),
    ...(input.note ? { note: input.note } : {}),
  };
}

/**
 * Read via the memory spine's cached recall snapshot when the caller has one (platform
 * 1.2.0 sync-recall seam, see RuntimePromptCompositionInput.memoryRecallSnapshot);
 * fall back to the direct registry read otherwise (unchanged pre-1.2.0 behavior).
 * Shared by the prompt text build and the receipt segment build so both derive
 * from the exact same record set, the receipt must describe what was actually
 * injected, never a different snapshot than the prompt text itself used.
 */
function resolveMemoryRecords(input: RuntimePromptCompositionInput): readonly MemoryRecord[] {
  return input.memoryRecallSnapshot ? input.memoryRecallSnapshot.records : input.memoryRegistry.getAll();
}

/**
 * The prompt sections that are read from local stores. They are built once per
 * composition and fed to both the prompt and its receipt, so the receipt shows
 * the text that was injected even when a store file changes in between.
 */
interface ComposedPromptParts {
  readonly vibe: string;
  readonly vibeSnapshot: AgentVibeSnapshot;
  readonly projectContext: string;
  readonly routines: string;
  readonly skills: string;
  readonly persona: string;
  readonly projectContextFiles: AgentProjectContextSnapshot;
  readonly routineSnapshot: AgentRoutineSnapshot;
  /** Null when the skill store could not be read; the prompt then carries the repair notice. */
  readonly skillSnapshot: AgentSkillSnapshot | null;
  readonly skillStoreError: unknown;
  readonly personaSnapshot: AgentPersonaSnapshot;
}

function buildRuntimePromptReceiptSegments(
  input: RuntimePromptCompositionInput,
  memoryRecords: readonly MemoryRecord[],
  memoryRanking: MemoryTurnRankingResult,
  memoryPrompt: string,
  composed: ComposedPromptParts,
): readonly PromptContextReceiptSegment[] {
  // The receipt reports the same VIBE.md reading the prompt was built from.
  const vibe = composed.vibeSnapshot;
  const vibePrompt = composed.vibe;
  const projectContext = composed.projectContextFiles;
  const projectContextPrompt = composed.projectContext;
  const activeMemory = memoryRanking.records.slice(0, DEFAULT_LIMIT);
  const activeMemoryIds = new Set(activeMemory.map((record) => record.id));
  const suppressedMemory = memoryRecords.filter((record) => !activeMemoryIds.has(record.id));
  const routineSnapshot = composed.routineSnapshot;
  const readyRoutines = routineSnapshot.enabledRoutines.filter(
    (routine) => routineGivenToTurns(routine) && evaluateAgentRoutineReadiness(routine).ready,
  );
  // Only the first few ready routines reach the prompt; the receipt counts what
  // was injected, and reports the cut ones as suppressed rather than applied.
  const activeRoutines = readyRoutines.slice(0, ENABLED_ROUTINES_PROMPT_LIMIT);
  const suppressedRoutines = routineSnapshot.enabledRoutines.filter(
    (routine) => !activeRoutines.some((active) => active.id === routine.id),
  );
  const routinePrompt = composed.routines;
  // A corrupt skills.json must not fail the turn: the prompt already carries the
  // repair notice (buildEnabledSkillsPrompt), so the receipt reads an empty
  // snapshot and says the same thing.
  let skillSnapshot: AgentSkillSnapshot;
  let skillStoreProblem: string | undefined;
  if (composed.skillSnapshot) {
    skillSnapshot = composed.skillSnapshot;
  } else {
    const error = composed.skillStoreError;
    skillSnapshot = {
      path: skillStorePath(input.shellPaths),
      skills: [],
      enabledSkills: [],
      bundles: [],
      enabledBundles: [],
      activeBundles: [],
      activeSkills: [],
    };
    skillStoreProblem = skillStoreUnreadableNotice(skillSnapshot.path, error).split('\n')[1];
  }
  // As with routines, the prompt carries only the first few in full; the
  // receipt counts those and reports the rest as suppressed, not applied.
  const activeBundles = skillSnapshot.activeBundles.slice(0, ENABLED_SKILL_BUNDLES_PROMPT_LIMIT);
  const activeSkills = skillSnapshot.activeSkills.slice(0, ENABLED_SKILLS_PROMPT_LIMIT);
  const candidateSkillIds = new Set([
    ...skillSnapshot.enabledSkills.map((skill) => skill.id),
    ...skillSnapshot.enabledBundles.flatMap((bundle) => bundle.skillIds),
  ]);
  const suppressedSkills = skillSnapshot.skills.filter(
    (skill) => candidateSkillIds.has(skill.id) && !activeSkills.some((active) => active.id === skill.id),
  );
  const suppressedBundles = skillSnapshot.enabledBundles.filter((bundle) => !activeBundles.some((active) => active.id === bundle.id));
  const skillPrompt = composed.skills;
  const personaSnapshot = composed.personaSnapshot;
  const activePersona = personaSnapshot.activePersona;
  const personaPrompt = composed.persona;
  const tierPrompt = input.tierPrompt;
  const capabilitySummaryText = buildCapabilitySummaryPrompt(input.capabilityIndex ?? null, input.hasTool) ?? '';

  return [
    receiptSegment({
      id: 'base_system_prompt',
      label: 'Base system prompt',
      order: 1,
      status: input.runtimePrompt ? 'active' : 'empty',
      activeCount: input.runtimePrompt ? 1 : 0,
      suppressedCount: 0,
      promptChars: input.runtimePrompt.length,
      promptText: input.runtimePrompt,
    }),
    receiptSegment({
      id: 'vibe',
      label: 'VIBE.md personality',
      order: 2,
      status: statusFor(vibe.files.length, vibe.blocked.length + vibe.files.filter((file) => file.truncated).length),
      activeCount: vibe.files.length,
      suppressedCount: vibe.blocked.length,
      promptChars: vibePrompt.length,
      promptText: vibePrompt,
      selected: vibe.files.map((file) => ({ path: file.path, scope: file.scope, truncated: file.truncated })),
      suppressed: vibe.blocked.map((file) => ({ path: file.path, scope: file.scope, reason: file.reason })),
    }),
    receiptSegment({
      id: 'project_context',
      label: 'Project context files',
      order: 3,
      status: statusFor(
        projectContext.files.length,
        projectContext.blocked.length + projectContext.files.filter((file) => file.truncated).length,
      ),
      activeCount: projectContext.files.length,
      suppressedCount: projectContext.blocked.length,
      promptChars: projectContextPrompt.length,
      promptText: projectContextPrompt,
      selected: projectContext.files.map((file) => ({ id: file.id, source: file.source, scope: file.scope, truncated: file.truncated })),
      suppressed: projectContext.blocked.map((file) => ({ id: file.id, source: file.source, reason: file.reason })),
    }),
    receiptSegment({
      id: 'operator_policy',
      label: 'GoodVibes Agent operator policy',
      order: 4,
      status: input.operatorPolicy ? 'active' : 'empty',
      activeCount: input.operatorPolicy ? 1 : 0,
      suppressedCount: 0,
      promptChars: input.operatorPolicy.length,
      promptText: input.operatorPolicy,
    }),
    receiptSegment({
      id: 'memory',
      label: 'Reviewed memory',
      order: 5,
      status: statusFor(activeMemory.length, suppressedMemory.length),
      activeCount: activeMemory.length,
      suppressedCount: suppressedMemory.length,
      promptChars: memoryPrompt.length,
      promptText: memoryPrompt,
      // Honest degrade note: when per-turn relevance scoring did not
      // run, no active-turn text, semantic index unavailable, or no vector match,
      // say so instead of silently presenting the fallback confidence/recency order as
      // if it were a relevance ranking. Combined with the memory spine's own
      // freshness note (see memoryRecallSnapshotNote) when the recall snapshot is
      // wire-sourced or stale, the ranking itself still runs against
      // `input.memoryRegistry` directly (rankMemoryForTurn's per-turn semantic query
      // needs a live vectorStats/searchSemantic call, which stays local-direct by the
      // same vector-diagnostics ruling used elsewhere in the 1.2.0 adoption), so this
      // note is about the RECORD SET's freshness, not the ranking.
      note: combineNotes(
        memoryRanking.scored ? undefined : memoryRanking.degradedReason,
        memoryRecallSnapshotNote(input.memoryRecallSnapshot),
      ),
      selected: activeMemory.map((record) => ({
        id: record.id,
        scope: record.scope,
        class: record.cls,
        confidence: record.confidence,
        reason: describeMemoryPromptEligibility(record).reason,
        // Per-turn relevance: honest wording, only present when actually scored.
        // F7a: the raw percent is paired with a qualitative band (see relevanceBand)
        // so a genuinely-lower-but-real score like "28%" doesn't read as noise.
        ...(memoryRanking.scored
          ? {
              relevance: `relevance to this turn: ${memoryRanking.relevanceById.get(record.id) ?? 0}% (${relevanceBand(memoryRanking.relevanceById.get(record.id) ?? 0)})`,
            }
          : {}),
      })),
      suppressed: suppressedMemory.slice(0, 12).map((record) => {
        // Honest, per-record reason (confidence + reviewState + provenance), never a
        // blanket "not reviewed"/"outside prompt limit" guess. A record lands in
        // "suppressed" either because it genuinely failed eligibility, or because it
        // passed eligibility but the top-N prompt slice cut it off, those are
        // different situations and must read differently. When the slice was
        // relevance-ranked, say what this record's relevance to the turn was too, so a
        // budget-limited cut reads as "less relevant than the other ten", not arbitrary.
        const eligibility = describeMemoryPromptEligibility(record);
        const relevanceSuffix = memoryRanking.scored
          ? ` (relevance to this turn: ${memoryRanking.relevanceById.get(record.id) ?? 0}%, ${relevanceBand(memoryRanking.relevanceById.get(record.id) ?? 0)})`
          : '';
        return {
          id: record.id,
          reviewState: record.reviewState,
          confidence: record.confidence,
          reason: eligibility.eligible
            ? `eligible (${eligibility.reason}) but outside the top-${DEFAULT_LIMIT} prompt slice${relevanceSuffix}, budget-limited, not a trust problem`
            : eligibility.reason,
        };
      }),
    }),
    receiptSegment({
      id: 'routines',
      label: 'Reviewed setup-ready routines',
      order: 6,
      status: statusFor(activeRoutines.length, suppressedRoutines.length),
      activeCount: activeRoutines.length,
      suppressedCount: suppressedRoutines.length,
      promptChars: routinePrompt.length,
      promptText: routinePrompt,
      selected: activeRoutines.map((routine) => ({ id: routine.id, name: routine.name })),
      suppressed: suppressedRoutines.slice(0, 12).map((routine) => ({
        id: routine.id,
        reviewState: routine.reviewState,
        missingRequirements: evaluateAgentRoutineReadiness(routine).missing.length,
        ...(readyRoutines.includes(routine) ? { reason: `ready, but outside the first ${ENABLED_ROUTINES_PROMPT_LIMIT} routines the prompt carries` } : {}),
      })),
    }),
    receiptSegment({
      id: 'skills',
      label: 'Reviewed setup-ready skills and bundles',
      order: 7,
      status: skillStoreProblem ? 'attention' : statusFor(activeSkills.length + activeBundles.length, suppressedSkills.length + suppressedBundles.length),
      ...(skillStoreProblem ? { note: skillStoreProblem } : {}),
      activeCount: activeSkills.length + activeBundles.length,
      suppressedCount: suppressedSkills.length + suppressedBundles.length,
      promptChars: skillPrompt.length,
      promptText: skillPrompt,
      selected: [
        ...activeBundles.map((bundle) => ({ id: bundle.id, domain: 'skill_bundle', name: bundle.name })),
        ...activeSkills.map((skill) => ({ id: skill.id, domain: 'skill', name: skill.name })),
      ],
      suppressed: [
        ...suppressedBundles.slice(0, 6).map((bundle) => ({
          id: bundle.id,
          domain: 'skill_bundle',
          reviewState: bundle.reviewState,
          ...(skillSnapshot.activeBundles.includes(bundle) ? { reason: `ready, but outside the first ${ENABLED_SKILL_BUNDLES_PROMPT_LIMIT} bundles the prompt carries` } : {}),
        })),
        ...suppressedSkills.slice(0, 12).map((skill) => ({
          id: skill.id,
          domain: 'skill',
          reviewState: skill.reviewState,
          missingRequirements: evaluateAgentSkillReadiness(skill).missing.length,
          ...(skillSnapshot.activeSkills.includes(skill) ? { reason: `ready, but outside the first ${ENABLED_SKILLS_PROMPT_LIMIT} skills the prompt carries; the prompt names it` } : {}),
        })),
      ],
    }),
    receiptSegment({
      id: 'persona',
      label: 'Active persona',
      order: 8,
      status: activePersona && !personaGivenToTurns(activePersona) ? 'attention' : activePersona ? 'active' : 'empty',
      activeCount: activePersona && personaGivenToTurns(activePersona) ? 1 : 0,
      suppressedCount: activePersona && !personaGivenToTurns(activePersona) ? 1 : 0,
      promptChars: personaPrompt.length,
      promptText: personaPrompt,
      selected: activePersona && personaGivenToTurns(activePersona) ? [{ id: activePersona.id, name: activePersona.name }] : [],
      suppressed:
        activePersona && !personaGivenToTurns(activePersona)
          ? [{ id: activePersona.id, name: activePersona.name, reviewState: activePersona.reviewState }]
          : [],
    }),
    receiptSegment({
      id: 'capabilities',
      label: 'Capability index',
      order: 0,
      status: capabilitySummaryText ? 'active' : 'empty',
      activeCount: input.capabilityIndex?.ready.length ?? 0,
      suppressedCount: (input.capabilityIndex?.needsSetup.length ?? 0) + (input.capabilityIndex?.unavailable.length ?? 0),
      promptChars: capabilitySummaryText.length,
      promptText: capabilitySummaryText,
      note: input.capabilityIndex
        ? `${input.capabilityIndex.ready.length} ready, ${input.capabilityIndex.needsSetup.length} need setup, ${input.capabilityIndex.unavailable.length} unavailable, ${input.capabilityIndex.disagreements.length} configured-but-unreported.`
        : 'The capability index has not been resolved for this session.',
    }),
    receiptSegment({
      id: 'context_window_supplement',
      label: 'Context-window supplement',
      order: 9,
      status: tierPrompt ? 'active' : 'empty',
      activeCount: tierPrompt ? 1 : 0,
      suppressedCount: 0,
      promptChars: tierPrompt.length,
      promptText: tierPrompt,
      note:
        input.contextWindow === null
          ? `Model ${modelLabel(input.model)} has an unknown context window; guidance comes from the registered model-tier reading.`
          : `Model ${modelLabel(input.model)} has context window ${input.contextWindow}; guidance comes from the registered model-tier reading.`,
    }),
  ];
}

export interface ComposedRuntimePromptResult {
  /** Combined fallback prompt (`staticSystemPrompt` + `dynamicSystemSuffix`) for providers without split-system support. */
  readonly prompt: string;
  /** Turn-invariant prefix (`runtimePrompt`, `operatorPolicy`, `vibe`, `projectContext`, `routines`, `skills`, `persona`, `supplement`) cached behind BP1. */
  readonly staticSystemPrompt: string;
  /** Turn-varying trailing block (per-turn ranked memory, dynamic capability summary, active occasion prompt) sent uncached after BP1. */
  readonly dynamicSystemSuffix: string;
  readonly receipt: PromptContextReceiptDraft;
}

const ACTIVE_OCCASION_GUIDANCE =
  'Occasion reminder active: use the wording verbatim (never add a date or day count), relay yes/no/later via `occasions action:"answer"` (`later` is never `no`), and if `yes` opens a gift interview, ask questions one at a time via `interview_answer` and close with `interview_record`.';

export async function composeRuntimePromptWithReceipt(
  input: RuntimePromptCompositionInput,
): Promise<ComposedRuntimePromptResult> {
  // Memory is one store for every project: this program's project's records and the person's own, never another
  // project's (memory-project.ts). The prompt and the receipt are both derived from this set.
  const project = memoryProjectOf(input.shellPaths.workingDirectory);
  const memoryRecords = resolveMemoryRecords(input).filter((record) => isMemoryForProject(record, project));
  // Bound to one arg: Array.filter passes (element, index, array), and
  // isPromptActiveMemory's second param is `now`, passing the callback bare
  // would leak the array index in as `now`, breaking the temporal-validity
  // check for every record past index 0.
  const eligibleMemory = memoryRecords.filter((record) => isPromptActiveMemory(record));
  const memoryRanking = await rankMemoryForTurn(input.memoryRegistry, eligibleMemory, input.turnText);
  const memoryPrompt = renderReviewedMemoryPrompt(memoryRanking) ?? '';
  const currentModel = modelLabel(input.model);
  const supplement = input.tierPrompt;
  const capabilitySummary = buildCapabilitySummaryPrompt(input.capabilityIndex ?? null, input.hasTool);
  // Each store is read once; the prompt text and the receipt are both derived from these reads.
  const projectContextFiles = discoverProjectContextFiles(input.shellPaths);
  const routineSnapshot = AgentRoutineRegistry.fromShellPaths(input.shellPaths).snapshot();
  let skillSnapshot: AgentSkillSnapshot | null = null;
  let skillStoreError: unknown;
  try {
    skillSnapshot = AgentSkillRegistry.fromShellPaths(input.shellPaths).snapshot();
  } catch (error) {
    skillStoreError = error;
  }
  const personaSnapshot = AgentPersonaRegistry.fromShellPaths(input.shellPaths).snapshot();
  const vibeSnapshot = discoverVibeFiles(input.shellPaths);
  const composed: ComposedPromptParts = {
    vibe: buildVibePrompt(input.shellPaths, vibeSnapshot) ?? '',
    vibeSnapshot,
    projectContext: buildProjectContextPrompt(input.shellPaths, projectContextFiles) ?? '',
    routines: buildEnabledRoutinesPrompt(input.shellPaths, routineSnapshot) ?? '',
    // An unreadable store has no snapshot to hand over, so the builder reads it itself and returns the repair notice.
    skills: buildEnabledSkillsPrompt(input.shellPaths, skillSnapshot ?? undefined) ?? '',
    persona: buildActivePersonaPrompt(input.shellPaths, personaSnapshot) ?? '',
    projectContextFiles,
    routineSnapshot,
    skillSnapshot,
    skillStoreError,
    personaSnapshot,
  };
  const staticSystemPrompt = joinPromptParts(
    input.runtimePrompt,
    input.operatorPolicy,
    composed.vibe,
    composed.projectContext,
    composed.routines,
    composed.skills,
    composed.persona,
    supplement,
  );
  const activeOccasionBlock = input.activeOccasionPrompt?.trim()
    ? joinPromptParts(input.activeOccasionPrompt.trim(), ACTIVE_OCCASION_GUIDANCE)
    : '';
  const dynamicSystemSuffix = joinPromptParts(
    memoryPrompt,
    capabilitySummary,
    activeOccasionBlock,
  );
  const prompt = joinPromptParts(staticSystemPrompt, dynamicSystemSuffix);
  const segments = buildRuntimePromptReceiptSegments(input, memoryRecords, memoryRanking, memoryPrompt, composed);
  const activeRecords = segments.reduce((total, segment) => total + segment.activeCount, 0);
  const suppressedRecords = segments.reduce((total, segment) => total + segment.suppressedCount, 0);
  return {
    prompt,
    staticSystemPrompt,
    dynamicSystemSuffix,
    receipt: {
      sessionId: input.sessionId,
      turnId: input.turnId ?? null,
      source: input.source ?? 'turn',
      provider: input.provider,
      model: currentModel,
      // Receipts keep a number: 0 records an unknown window.
      contextWindow: input.contextWindow ?? 0,
      promptChars: prompt.length,
      approxPromptTokens: approxTokens(prompt),
      activeRecords,
      suppressedRecords,
      segments,
    },
  };
}

export interface PromptContextTurnOutcomeInput {
  readonly turnId: string;
  readonly status: PromptContextTurnOutcomeStatus;
  readonly terminalEvent: PromptContextTurnTerminalEvent;
  readonly stopReason: string;
  readonly completedAt?: number | undefined;
  readonly detail?: string | undefined;
}

/** What a single journal compaction reclaimed, the disclosure record for the reap. */
export interface PromptContextReceiptCompaction {
  readonly path: string;
  readonly reason: 'load' | 'append-threshold';
  /** Receipts dropped for aging past the TTL, and for falling outside the count cap. */
  readonly expiredReceipts: number;
  readonly overflowReceipts: number;
  /** Turn-outcome lines retired because the receipt/turn they describe is gone. */
  readonly droppedOutcomes: number;
  /** Unparseable lines (torn tails, zero-filled blocks) dropped by the rewrite. */
  readonly droppedInvalidLines: number;
  readonly keptReceipts: number;
  readonly keptOutcomes: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly bytesReclaimed: number;
  /** False when nothing needed dropping, so the file was left untouched. */
  readonly rewritten: boolean;
}

export class AgentPromptContextReceiptStore {
  private readonly receipts: PromptContextReceipt[] = [];
  private sequence = 0;
  private appendsSinceCompaction = 0;
  private lastCompactionSummary: PromptContextReceiptCompaction | null = null;

  public constructor(
    private readonly receiptPath?: string,
    private readonly limit = RECEIPT_STORE_LIMIT,
    private readonly maxAgeMs = RECEIPT_MAX_AGE_MS,
    private readonly compactAfterAppends = RECEIPT_COMPACT_AFTER_APPENDS,
  ) {
    this.load();
  }

  /** The most recent compaction's disclosure record, or null when none has run. */
  public lastCompaction(): PromptContextReceiptCompaction | null {
    return this.lastCompactionSummary;
  }

  /** Re-apply both bounds to the on-disk journal now; a no-op when nothing needs dropping, so repeated calls never churn the file. */
  public compactNow(): PromptContextReceiptCompaction | null {
    this.locked(() => this.compact('append-threshold'));
    return this.lastCompactionSummary;
  }

  public record(draft: PromptContextReceiptDraft): PromptContextReceipt {
    const sequence = this.sequence + 1;
    this.sequence = sequence;
    const createdAt = Date.now();
    const receipt: PromptContextReceipt = {
      ...draft,
      // The random tail keeps two processes sharing one journal from minting the same id in the same millisecond.
      receiptId: `promptctx-${createdAt.toString(36)}-${sequence.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt,
      sequence,
    };
    this.receipts.unshift(receipt);
    this.trim();
    this.append(receipt);
    return receipt;
  }

  public latest(): PromptContextReceipt | null {
    return this.receipts[0] ?? null;
  }

  public list(limit = 20): readonly PromptContextReceipt[] {
    return this.receipts.slice(0, Math.max(1, Math.min(this.limit, Math.trunc(limit))));
  }

  public get(receiptId: string): PromptContextReceipt | null {
    return this.receipts.find((receipt) => receipt.receiptId === receiptId) ?? null;
  }

  public count(): number {
    return this.receipts.length;
  }

  public recordTurnOutcome(input: PromptContextTurnOutcomeInput): PromptContextTurnOutcome | null {
    const turnId = input.turnId.trim();
    if (!turnId) return null;
    const detail = compactOutcomeDetail(input.detail);
    const matchingReceiptIds = this.receipts.filter((receipt) => receipt.turnId === turnId).map((receipt) => receipt.receiptId);
    const outcome: PromptContextTurnOutcome = {
      turnId,
      status: input.status,
      terminalEvent: input.terminalEvent,
      stopReason: input.stopReason,
      completedAt: input.completedAt ?? Date.now(),
      receiptIds: matchingReceiptIds,
      ...(detail ? { detail } : {}),
    };
    this.applyTurnOutcome(outcome);
    this.appendTurnOutcome(outcome);
    return outcome;
  }

  private append(receipt: PromptContextReceipt): void {
    this.appendLine(`${JSON.stringify(receipt)}\n`);
  }

  private appendTurnOutcome(outcome: PromptContextTurnOutcome): void {
    this.appendLine(`${JSON.stringify({ kind: 'turn_outcome', outcome })}\n`);
  }

  /**
   * The journal is a diagnostic record: a full disk or a read-only directory
   * leaves a gap in it, it must not fail the turn that was being composed. The
   * append and any compaction it triggers share one cross-process lock, so a
   * compaction never rewrites the file from a read that missed another
   * process's append.
   */
  private appendLine(line: string): void {
    const path = this.receiptPath;
    if (!path) return;
    try {
      this.locked(() => {
        mkdirSync(dirname(path), { recursive: true });
        appendFileSync(path, line, 'utf-8');
        this.noteAppend();
      });
    } catch (error) {
      logger.warn('Prompt context receipt journal append failed; the receipt is kept in memory only', { path, error: summarizeError(error) });
    }
  }

  /** Run `fn` under the journal's cross-process lock; where the lock itself cannot be taken (read-only directory), run it unlocked. */
  private locked<T>(fn: () => T): T {
    const path = this.receiptPath;
    if (!path) return fn();
    let started = false;
    try {
      return runStoreFileUpdateSync(path, () => { started = true; return fn(); });
    } catch (error) {
      if (started) throw error;
      return fn();
    }
  }

  /** Bound the journal DURING a long run, not only at the next start: once enough appends pile up since the last compaction, rewrite the file. */
  private noteAppend(): void {
    this.appendsSinceCompaction += 1;
    if (this.appendsSinceCompaction >= Math.max(1, this.compactAfterAppends)) this.compact('append-threshold');
  }

  private load(): void {
    if (!this.receiptPath || !existsSync(this.receiptPath)) return;
    const survivors = this.locked(() => this.compact('load'));
    if (!survivors) return;
    const recentReceipts = [...survivors.receipts];
    for (const outcome of survivors.outcomes) {
      for (const [index, receipt] of recentReceipts.entries()) {
        if (receipt.turnId === outcome.turnId || outcome.receiptIds.includes(receipt.receiptId)) {
          recentReceipts[index] = { ...receipt, turnOutcome: outcome };
        }
      }
    }
    this.receipts.push(...recentReceipts.reverse());
    this.sequence = this.receipts.reduce((max, receipt) => Math.max(max, receipt.sequence), 0);
    this.trim();
  }

  /**
   * Rewrite the journal holding only the records that survive BOTH bounds, and
   * disclose what that reclaimed. Crash-safe: survivors go to a temp file renamed
   * into place, so a process dying mid-compaction leaves the original journal
   * intact (a truncate-then-rewrite would lose the whole journal). Concurrent
   * compactions never share a temp file (see utils/store-file.ts), so the last
   * rename wins with a bounded, validated journal.
   * Idempotent: when nothing needs dropping the file is left untouched.
   */
  private compact(reason: 'load' | 'append-threshold'): ReceiptJournalSurvivors | null {
    if (!this.receiptPath) return null;
    this.appendsSinceCompaction = 0;
    if (!existsSync(this.receiptPath)) return null;
    const path = this.receiptPath;
    const contents = readReceiptJournal(path);
    const survivors = selectReceiptJournalSurvivors(contents, this.limit, this.maxAgeMs, Date.now());
    const dropped = survivors.expiredReceipts + survivors.overflowReceipts + survivors.droppedOutcomes + contents.invalidLines;
    const body = formatReceiptJournal(survivors);
    const bytesAfter = Buffer.byteLength(body, 'utf-8');
    let rewritten = false;
    if (dropped > 0) {
      try {
        writeStoreFile(path, body);
        rewritten = true;
      } catch (error) {
        logger.warn('Prompt context receipt journal compaction failed; journal left as-is', { path, error: summarizeError(error) });
      }
    }
    const summary: PromptContextReceiptCompaction = {
      path,
      reason,
      expiredReceipts: survivors.expiredReceipts,
      overflowReceipts: survivors.overflowReceipts,
      droppedOutcomes: survivors.droppedOutcomes,
      droppedInvalidLines: contents.invalidLines,
      keptReceipts: survivors.receipts.length,
      keptOutcomes: survivors.outcomes.length,
      bytesBefore: contents.bytes,
      bytesAfter: rewritten ? bytesAfter : contents.bytes,
      bytesReclaimed: rewritten ? Math.max(0, contents.bytes - bytesAfter) : 0,
      rewritten,
    };
    this.lastCompactionSummary = summary;
    // Disclosure carries counts, byte totals and the path only, receipt segments hold prompt/context material and never go to the log.
    if (rewritten) logger.info('Prompt context receipt journal compacted', { ...summary });
    return survivors;
  }

  private applyTurnOutcome(outcome: PromptContextTurnOutcome): void {
    for (const [index, receipt] of this.receipts.entries()) {
      if (receipt.turnId === outcome.turnId || outcome.receiptIds.includes(receipt.receiptId)) {
        this.receipts[index] = { ...receipt, turnOutcome: outcome };
      }
    }
  }

  /** Apply the same two bounds in memory that compaction applies on disk, so the surfaces never list what the journal no longer keeps. */
  private trim(): void {
    const now = Date.now();
    for (let index = this.receipts.length - 1; index >= 0; index -= 1) {
      const receipt = this.receipts[index];
      if (receipt && Number.isFinite(receipt.createdAt) && now - receipt.createdAt > this.maxAgeMs) {
        this.receipts.splice(index, 1);
      }
    }
    this.receipts.splice(this.limit);
  }
}
