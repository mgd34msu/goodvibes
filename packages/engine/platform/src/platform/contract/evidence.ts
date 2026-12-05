/**
 * A unit's evidence: what Jev
 * reads when it checks the unit. The diff of the paths the unit touched, the
 * claim verification and gate results (at the triggers that run them), the
 * agent's complete output and the commands it ran.
 *
 * Where the diff comes from:
 * - In git (the unit's item worktree in worktree mode, the project root in
 *   shared mode): paths whose exact local source differs from the unit's
 *   baseline (taken in that tree when its agent was spawned), that are new, or
 *   that commits since the baseline changed, each diffed against the baseline
 *   HEAD, or shown whole when git has no diff for it. The agent's work is
 *   uncommitted until the unit passes, so the item branch's commits alone
 *   would show none of it.
 * - Outside git: the paths the unit's write and edit calls named, with their
 *   current text.
 *
 * Everything here is collection and arithmetic over sizes; no judgment.
 */
import { lstat, readFile, readlink } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import type { JsonValue } from '@goodvibes/judgment';
import { GitService } from '../git/service.js';
import { isOrdinaryProjectPath } from '../orchestration/dirty-file-observation.js';
import { readDirtyTreePaths } from '../orchestration/dirty-guard.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { acceptedResearchIds } from './accepted-research.js';
import { verifyUnitClaims } from './claims.js';
import { commandObservation } from './command-observation.js';
import { currentFileObservationsAsync } from './current-file-observations.js';
import { gateEventSummary, runContractGates } from './gates.js';
import { ownerEvidenceForModel } from './owner-evidence.js';
import { readNativePrivateReceiptArchives, verifyPrivateReceiptPreservation } from './private-read-receipts.js';
import { compareJsonReadReferences, compareReadReferences } from './read-reference-comparison.js';
import { assignedReviewPaths, reviewInventoryObservationAsync, reviewProjectPath } from './review-inventory.js';
import { assertBaselineExecutionRootCurrent, baselineChangedPaths } from './tree-baseline.js';
import type { CheckTrigger, ContractUnit, ContractView } from './types.js';
import { mergeSourceReads, sourceReadsFromFolded } from './evidence-reads.js';
import {
  CHECK_READING_RULES,
  trimEvidence,
  type FileChange,
  type SourceReadEvidence,
  type UnitEvidence,
  type UnitEvidenceSources,
} from './evidence-types.js';

export { currentFileObservations } from './current-file-observations.js';
export {
  CHECK_READING_RULES,
  COMMAND_HEAD_LINES,
  COMMAND_LINE_CAP_CHARS,
  DIFF_FILE_CAP_CHARS,
  EVIDENCE_TOKEN_BUDGET,
  GATE_OUTPUT_CAP_CHARS,
  MAX_COMMANDS,
  MAX_LISTED_PATHS,
  OUTPUT_CAP_CHARS,
  headAndTail,
  listedPaths,
  tail,
  trimEvidence,
  type CheckState,
  type CommandExecutionReceipt,
  type ContractTurnRecord,
  type EvidenceCommand,
  type FileChange,
  type FoldedReads,
  type RawUnitEvidence,
  type SourceReadEvidence,
  type UnitEvidence,
  type UnitEvidenceSources,
} from './evidence-types.js';
export {
  foldTurnReads,
  foldWrittenPaths,
  mergeSourceReads,
  sourceReadsFromFolded,
  sourceReadsFromTurns,
  writtenPaths,
} from './evidence-reads.js';
export {
  commandReceiptsFromTurns,
  commandsFromTurns,
  compactCompletionCommands,
  headLines,
  mergeCommandReceipts,
} from './evidence-commands.js';
export {
  evidenceTokens,
  judgeEvidence,
  judgeState,
  qualityState,
} from './evidence-projection.js';

// ── Changed paths and their diffs ─────────────────────────────────────────────

async function git(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(['git', '-C', cwd, '--literal-pathspecs', ...args], { stdout: 'pipe', stderr: 'pipe' });
    const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    return code === 0 ? stdout : null;
  } catch (error) {
    logger.warn('contract evidence: git did not run', { args: args.join(' '), error: summarizeError(error) });
    return null;
  }
}

/** A file's current text for evidence, or a note when it is gone or binary. Read off the event loop. */
async function fileText(cwd: string, path: string): Promise<string> {
  const selected = isAbsolute(path) ? relative(cwd, path) : path;
  if (!isOrdinaryProjectPath(selected)) return `(${path} could not be safely read)`;
  const absolute = join(cwd, selected);
  try {
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink()) return `symlink ${path} -> ${await readlink(absolute)}`;
    if (!stat.isFile()) return `(${path} could not be safely read)`;
    const bytes = await readFile(absolute);
    if (bytes.includes(0)) return `(binary file, ${bytes.length} bytes)`;
    return bytes.toString('utf-8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? `(${path} no longer exists)` : `(${path} could not be safely read)`;
  }
}

/** Splits a unified diff into one entry per file, keyed by its new path. */
export function splitUnifiedDiff(unifiedDiff: string): FileChange[] {
  const changes: FileChange[] = [];
  for (const chunk of unifiedDiff.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith('diff --git ')) continue;
    const line = chunk.slice(0, chunk.indexOf('\n') === -1 ? chunk.length : chunk.indexOf('\n'));
    // An unrenamed file names one path twice; reading it by length keeps a name containing " b/" whole.
    const rest = line.slice('diff --git '.length), length = (rest.length - 5) / 2;
    const same = Number.isInteger(length) && length > 0 ? rest.slice(2, 2 + length) : undefined;
    if (same !== undefined && rest === `a/${same} b/${same}`) { changes.push({ path: same, diff: chunk.trimEnd() }); continue; }
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    if (header !== null) changes.push({ path: header[2]!, diff: chunk.trimEnd() });
  }
  return changes;
}

/** Paths per `git diff` argument list, so a large change never exceeds the system's argument limit. */
const DIFF_PATHS_PER_CALL = 1_000;

/**
 * Shared mode: what changed in `cwd` since the unit's baseline, with each
 * path's diff. One `git diff` covers every changed path (split per file);
 * a path the combined diff does not attribute (an unusual name git quotes)
 * is diffed on its own. The baseline must be able to certify this tree.
 */
async function sharedTreeChanges(cwd: string, baseline: ContractUnit['baseline']): Promise<FileChange[]> {
  if (baseline) assertBaselineExecutionRootCurrent(cwd, baseline);
  const paths = new Set(await baselineChangedPaths(cwd, (await readDirtyTreePaths(cwd)).paths, baseline));
  const head = (await git(cwd, ['rev-parse', 'HEAD']))?.trim() || null;
  const base = baseline?.head ?? head;
  if (baseline?.head && head !== null && head !== baseline.head) {
    const committed = await git(cwd, ['diff', '--name-only', '--no-renames', baseline.head, head]);
    for (const path of (committed ?? '').split('\n').filter(Boolean)) paths.add(path);
  }
  const ordered = [...paths];
  const diffs = new Map<string, string>();
  if (base !== null) {
    for (let start = 0; start < ordered.length; start += DIFF_PATHS_PER_CALL) {
      const combined = await git(cwd, ['diff', '--no-renames', base, '--', ...ordered.slice(start, start + DIFF_PATHS_PER_CALL)]);
      for (const change of splitUnifiedDiff(combined ?? '')) if (paths.has(change.path)) diffs.set(change.path, change.diff);
    }
  }
  const changes: FileChange[] = [];
  for (const path of ordered) {
    let diff = diffs.get(path);
    if (diff === undefined && base !== null) diff = (await git(cwd, ['diff', '--no-renames', base, '--', path]))?.trimEnd() ?? '';
    changes.push({ path, diff: diff !== undefined && diff.trim().length > 0 ? diff : `new file ${path}\n${await fileText(cwd, path)}` });
  }
  return changes;
}

/** Outside git: the paths the unit wrote or edited, with their current text. */
async function writtenChanges(cwd: string, written: Iterable<string>): Promise<FileChange[]> {
  return Promise.all([...written].map(async (path) => ({
    path: isAbsolute(path) ? relative(cwd, path) : path,
    diff: `${path}\n${await fileText(cwd, path)}`,
  })));
}

// ── Collection ────────────────────────────────────────────────────────────────

/** Triggers whose evidence includes gate results (design 4.3). */
const GATED_TRIGGERS: ReadonlySet<CheckTrigger> = new Set(['completion', 'agent-failed', 'fix-passed', 'resume', 'owner-amend']);

/** The changed files of a unit, from the source its isolation mode gives. */
export async function collectChanges(unit: Pick<ContractUnit, 'baseline'>, sources: Pick<UnitEvidenceSources, 'cwd' | 'writtenPaths'>): Promise<FileChange[]> {
  if (GitService.isGitRepo(sources.cwd)) return sharedTreeChanges(sources.cwd, unit.baseline);
  return writtenChanges(sources.cwd, sources.writtenPaths);
}

/**
 * Collects a unit's complete evidence for one check: the diff
 * always; claims at completion and at resume; gates at every trigger but turn-end.
 */
export async function collectUnitEvidence(
  contract: Pick<ContractView, 'id' | 'sessionId'> & Partial<Pick<ContractView, 'status' | 'decisions' | 'createdAt' | 'origin' | 'criteria' | 'groups' | 'units' | 'proposedUnits' | 'projectRoot' | 'inputSnapshot' | 'reviewInventory' | 'reviewExclusions' | 'isolation'>>,
  unit: Pick<ContractUnit, 'id' | 'goal' | 'brief' | 'files' | 'baseline' | 'readEvidence' | 'commandEvidence'>,
  trigger: CheckTrigger,
  sources: UnitEvidenceSources,
): Promise<UnitEvidence> {
  const collected = await collectChanges(unit, sources);
  const scope = sources.paths;
  const changes = scope === null || scope === undefined ? collected : collected.filter((change) => scope.has(change.path));
  // Claims are checked against the unit's own baseline-scoped changes (the same paths the evidence lists), not the whole tree.
  const claims = trigger === 'completion' || trigger === 'resume'
    ? verifyUnitClaims(sources.report, { cwd: sources.cwd, mustWrite: sources.mustWrite, changedPaths: changes.map((change) => change.path) })
    : undefined;
  const configuredGates = GATED_TRIGGERS.has(trigger)
    ? await runContractGates({
      configManager: sources.configManager,
      cwd: sources.cwd,
      runtimeBus: sources.runtimeBus,
      sessionId: contract.sessionId,
      contractId: contract.id,
      targetId: unit.id,
      project: contract.projectRoot,
      // In a shared tree the results are evidence for this unit's files only, so the owner's other saves leave them current.
      ...(contract.isolation === 'shared' ? { scope: changes.map((change) => change.path) } : {}),
      // Only the gates that check something this unit changed run: a unit that changed nothing is not gated.
      changedPaths: changes.map((change) => change.path),
      signal: sources.signal,
    })
    : undefined;
  const preservation = verifyPrivateReceiptPreservation(contract, unit, sources.cwd);
  const gates = preservation ? [...(configuredGates ?? []), preservation] : configuredGates;
  const planChecks = contract.decisions?.filter(decision => decision.action === 'plan-accepted' && decision.targetId === contract.id)
    .map(decision => ({ at: decision.at, reason: decision.reason, decisionIds: [...decision.decisionIds] })) ?? [];
  const firstUnitStartedAt = contract.decisions?.find(decision => decision.action === 'spawned' && contract.units?.some(unit => unit.id === decision.targetId))?.at;
  const currentReads = sourceReadsFromFolded(sources.reads, sources.mustWrite ? [] : unit.files, sources.output);
  const observedReads = sources.mustWrite ? currentReads : mergeSourceReads(unit.readEvidence ?? [], currentReads);
  const currentUnit = contract.units?.find(planned => planned.id === unit.id);
  // Assignment is not inspection. Unread assigned files remain in the
  // unit's review inventory slice, but cannot enter check.reviewedFiles
  // without an actual returned read. Only the files this check is about are
  // observed: the unit's own files, reads and changes, and the earlier reviews
  // of files inside its assigned slice.
  const slice = contract.reviewInventory ? new Set(assignedReviewPaths(contract.reviewInventory, unit.files)) : undefined;
  const currentFiles = planChecks.length ? await currentFileObservationsAsync(sources.cwd, [...unit.files,
    ...observedReads.filter(read => read.returnedLines > 0).flatMap(read => {
      const path = reviewProjectPath(sources.cwd, read.path);
      return path === undefined ? [] : [path];
    }), ...changes.map(change => change.path),
    ...(slice === undefined ? [] : (contract.units ?? []).flatMap(planned => planned.checks.at(-1)?.reviewedFiles?.map(file => file.path) ?? []).filter(path => slice.has(path)))],
  { owner: contract }, sources.signal) : [];
  const owner = sources.ownerEvidence;
  const ownerReads = owner && typeof owner === 'object' && !Array.isArray(owner) && Array.isArray(owner['sourceReads'])
    ? owner['sourceReads'].flatMap(read => read && typeof read === 'object' && !Array.isArray(read) && typeof read['path'] === 'string'
      && Array.isArray(read['returnedRanges']) && read['returnedRanges'].every(range => typeof range === 'string')
      ? [{ path: read['path'], returnedRanges: read['returnedRanges'] as string[] }] : []) : [];
  const observationSources: { source: string; reads: readonly Pick<SourceReadEvidence, 'path' | 'returnedRanges'>[] }[] = [
    { source: `current unit ${unit.id}`, reads: observedReads },
    ...(contract.units ?? []).filter(planned => planned.id !== unit.id && planned.status === 'passed')
      .map(planned => ({ source: `passed unit ${planned.id}`, reads: planned.readEvidence ?? [] })),
    { source: 'qualified original-owner observations', reads: ownerReads },
  ];
  // A derived check can name a root or another derived requirement by id.
  // Supply that actual obligation, not just its id or the worker's summary.
  const allCriteria = [...(contract.criteria ?? []), ...(contract.groups ?? []).flatMap(group => group.criteria),
    ...(contract.units ?? []).flatMap(planned => planned.criteria)];
  const referenced = new Set(currentUnit?.criteria.flatMap(criterion => criterion.serves) ?? []);
  const assignedText = unit.goal + '\n' + unit.brief;
  for (const criterion of contract.criteria ?? []) {
    const escaped = criterion.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp('(?<![\\w.-])' + escaped + '(?![\\w-]|\\.[\\w-])').test(assignedText)) referenced.add(criterion.id);
  }
  for (const id of referenced) for (const parent of allCriteria.find(criterion => criterion.id === id)?.serves ?? []) referenced.add(parent);
  const referencedCriteria = allCriteria.filter(criterion => referenced.has(criterion.id));
  const requirements = { unitId: unit.id, brief: unit.brief,
    referencedCriteria: referencedCriteria.map(criterion => ({
      id: criterion.id, text: criterion.text, origin: criterion.origin, serves: [...criterion.serves],
      ...(criterion.quote === undefined ? {} : { quote: criterion.quote }),
    })),
    sourceReferenceComparisons: compareReadReferences([{ field: 'unit.brief', text: unit.brief },
      ...referencedCriteria.map(criterion => ({ field: `criterion ${criterion.id}`, text: criterion.text }))],
      observationSources.flatMap(source => source.reads), observationSources),
    sourceJsonReferenceComparisons: compareJsonReadReferences(observedReads, currentFiles, observationSources),
  };
  const repairing = currentUnit?.criteria.some(criterion => criterion.origin === 'fix') === true;
  const dependencyIds = new Set(currentUnit?.dependsOn ?? []);
  const researchIds = acceptedResearchIds({ units: contract.units ?? [] });
  for (const id of dependencyIds) for (const ancestor of contract.units?.find(planned => planned.id === id)?.dependsOn ?? []) dependencyIds.add(ancestor);
  const referencesExecution = (id: string | undefined): boolean => id !== undefined && new RegExp('(?<![\\w.-])'
    + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-]|\\.[\\w-])').test(unit.brief + '\n' + sources.output);
  const privateArtifacts = readNativePrivateReceiptArchives(contract, unit.files);
  return trimEvidence({ output: sources.output, changes, claims, gates, commands: unit.commandEvidence ?? [],
    sourceReads: observedReads,
    ...(planChecks.length ? { orchestration: { contractId: contract.id, ...(contract.status === undefined ? {} : { status: contract.status }), planChecks,
      requirements,
      // The model view: this unit's files and the quoted reads, no call ids or journal sizes.
      ...(sources.ownerEvidence === undefined ? {} : { ownerPriorReads: ownerEvidenceForModel(sources.ownerEvidence, unit.files) ?? null }),
      currentFiles,
      ...(contract.reviewInventory && contract.projectRoot && contract.units ? { reviewInventory: await reviewInventoryObservationAsync({ ...contract, projectRoot: contract.projectRoot, units: contract.units }, currentFiles, sources.signal, unit.files) as unknown as JsonValue } : {}),
      ...(privateArtifacts.length ? { privateArtifacts } : {}),
      ...(contract.createdAt === undefined ? {} : { createdAt: contract.createdAt }),
      ...(contract.origin === undefined ? {} : { origin: contract.origin }),
      ...(firstUnitStartedAt === undefined ? {} : { firstUnitStartedAt }),
      ...(contract.proposedUnits === undefined ? {} : { proposedUnits: contract.proposedUnits.map(unit => ({ task: unit.task, ...(unit.template === undefined ? {} : { template: unit.template }) })) }),
      ...(contract.units === undefined ? {} : { plannedUnits: contract.units.map(planned => ({ id: planned.id, title: planned.title, goal: planned.goal, role: planned.role,
        briefSource: { storage: 'native-contract-store', contractId: contract.id, unitId: planned.id, field: 'brief', bytes: Buffer.byteLength(planned.brief) },
        ...(planned.id === unit.id ? {} : { status: planned.status,
          latestCheck: planned.checks.length ? { id: planned.checks.at(-1)!.id, trigger: planned.checks.at(-1)!.trigger,
            result: planned.checks.at(-1)!.result, decisionIds: [...planned.checks.at(-1)!.decisionIds],
            // Another unit's gates are its own evidence: their outcomes are shown, their output stays on that unit's check.
            ...(planned.checks.at(-1)!.gates === undefined ? {} : { gates: planned.checks.at(-1)!.gates!.map(gate => ({ ...gateEventSummary(gate) })) }) } : null,
          ...(planned.status === 'passed' ? { readObservations: (planned.readEvidence ?? []).map(read => ({ path: read.path,
            returnedRanges: [...read.returnedRanges], returnedLines: read.returnedLines })),
            commands: (planned.commandEvidence ?? []).map((command, index) => {
              const observed = commandObservation(command);
              if (currentUnit === undefined || currentUnit.role === 'integration' || dependencyIds.has(planned.id) || referencesExecution(command.callId)) return { ...observed };
              const { command: script, head, ...identity } = command;
              return { ...identity, observationKind: 'retained-command-receipt-index',
                ...('exitCode' in observed && typeof observed.exitCode === 'number'
                  && 'executionSucceeded' in observed && typeof observed.executionSucceeded === 'boolean'
                  ? { exitCode: observed.exitCode, executionSucceeded: observed.executionSucceeded, toolCallSucceeded: command.success } : {}),
                commandBytes: Buffer.byteLength(script),
                captureBytes: Buffer.byteLength(head),
                bodySource: { storage: 'native-contract-store', contractId: contract.id, unitId: planned.id, field: 'commandEvidence', index } };
            }),
            ...(currentUnit?.role === 'integration' || (repairing && (planned.role === 'integration' || dependencyIds.has(planned.id) || researchIds.has(planned.id)))
              ? { acceptedAnswer: planned.answer ?? '' } : {}) } : {}) }),
        criteria: planned.criteria.map(criterion => ({ id: criterion.id, text: criterion.text, serves: [...criterion.serves],
          ...(criterion.contribution ? { contribution: { ...criterion.contribution } } : {}),
          ...(planned.id !== unit.id && planned.status === 'passed' ? { verdict: criterion.status } : {}) })) })) }),
      readingRules: CHECK_READING_RULES,
      meaning: 'Host records for this current contract. The complete assigned unit brief and exact referenced requirements are supplied in requirements. Other units are represented by their goals, exact criteria, actual scoped checks, observations, command receipts and accepted results. Integration checks receive prior commands in full. Other checks receive full command/result bodies for their dependency closure or explicitly referenced execution ids; unrelated prior commands retain their identities, statuses and native storage locations, not proof of unshown results. Old worker instructions remain unchanged at briefSource; they are not this unit\'s requirements. A passed peer criterion verdict establishes only its checked scope. Plan and prior-unit acceptance do not approve the unit now being checked.' } } : {}) }, unit);
}
