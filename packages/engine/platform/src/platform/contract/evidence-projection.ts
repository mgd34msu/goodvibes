/**
 * Model-facing check-state construction and normal-context fitting for unit evidence.
 */
import { estimateTokens, type JsonValue } from '@goodvibes/judgment';
import { parseCompletionReport } from '../agents/completion-report.js';
import { projectCheckEvidence } from './check-evidence-projection.js';
import { commandObservation } from './command-observation.js';
import { compactJsonReference } from './json-reference.js';
import type { ContractUnit } from './types.js';
import { compactCompletionCommands, isInspectionReceipt } from './evidence-commands.js';
import { citedRangesForPath } from './evidence-reads.js';
import {
  headAndTail,
  listedPaths,
  type CheckState,
  type EvidenceCommand,
  type UnitEvidence,
} from './evidence-types.js';

/** The gate results a check state carries. */
function gateEvidence(gates: NonNullable<UnitEvidence['gates']>): JsonValue {
  return gates.map<JsonValue>(gate => {
    const record: Record<string, JsonValue> = { gate: gate.gate, passed: gate.passed, skipped: gate.skipped === true, output: gate.output };
    if (gate.outcome === undefined) return record;
    record['outcome'] = gate.outcome;
    record['required'] = gate.required === true;
    if (gate.reason !== undefined) record['reason'] = gate.reason;
    if (gate.completion?.kind === 'assertions') record['completion'] = { kind: gate.completion.kind, runner: gate.completion.runner, checks: { ...gate.completion.checks } };
    else if (gate.completion?.kind === 'command-exit') record['completion'] = { kind: gate.completion.kind, exitCode: gate.completion.exitCode };
    if (gate.provenance) {
      const { scope, ...provenance } = gate.provenance;
      record['provenance'] = scope === undefined ? { ...provenance } : { ...provenance, scope: [...scope] };
    }
    return record;
  });
}

function partitionedCommandEvidence(commands: readonly EvidenceCommand[]): {
  readonly commands: JsonValue[];
  readonly inspections?: JsonValue[];
} {
  const execCommands: JsonValue[] = [];
  const inspections: JsonValue[] = [];
  for (const command of commands) {
    const observed = { ...commandObservation(command) } as JsonValue;
    if (isInspectionReceipt(command)) inspections.push(observed);
    else execCommands.push(observed);
  }
  return inspections.length > 0 ? { commands: execCommands, inspections } : { commands: execCommands };
}

/**
 * Host operations not already in the state: the owner-read validation and the
 * private archive reads. The current-file reads are in `orchestration.currentFiles`
 * once and are not repeated here.
 */
function actualHostOperations(evidence: UnitEvidence): JsonValue[] {
  const orchestration = evidence.orchestration;
  if (!orchestration || typeof orchestration !== 'object' || Array.isArray(orchestration)) return [];
  const archives = orchestration['privateArtifacts'];
  const owner = orchestration['ownerPriorReads'];
  const ownerValidation = owner && typeof owner === 'object' && !Array.isArray(owner)
    && owner['kind'] === 'original-owner-read-observations' ? owner['hostValidation'] : undefined;
  return [...(ownerValidation ? [ownerValidation] : []), ...(Array.isArray(archives) ? archives : []).flatMap(archive => archive && typeof archive === 'object' && !Array.isArray(archive)
    && archive['kind'] === 'contract-read-receipts' && archive['hostFileRead'] ? [archive['hostFileRead']] : [])];
}

function sourceReadState(evidence: UnitEvidence): CheckState {
  if (!evidence.sourceReads?.length) return {};
  const host = evidence.orchestration;
  const currentFiles = host && typeof host === 'object' && !Array.isArray(host) && Array.isArray(host['currentFiles']) ? host['currentFiles'] : [];
  return {
    sourceReads: evidence.sourceReads.map(read => ({ ...compactJsonReference(read, currentFiles), returnedRanges: [...read.returnedRanges] })),
    sourceReadMeaning: 'These host-collected ranges establish which complete source lines were actually returned by successful read tools. Host-bound offsets retain plain returns as well as numbered ones; displayed line labels may be normalized from those offsets. returnedContent carries actual retained source text, as contentKind records; it may be a subset of returnedRanges. A referenceProjection explicitly marks a byte-bound JSON view with display labels and whitespace outside string literals removed; all original tokens and literal values remain, and exact original returned text stays retained. For large inputs, Jev may identify receipt-only citation paragraphs: their source quotations are omitted from this check view while the full report, all returned-range records and raw saved evidence remain intact. Substantive and mixed citation contexts retain their primary text. Read scope alone does not establish semantic review quality or validate findings; missing primary text is not proof of a substantive claim. Judge the substantive work against the provided source evidence separately. This is the current native acceptance check; do not demand an earlier approval of this same check.',
  };
}

/** The evidence object the judge reads beside the output. */
export function judgeEvidence(evidence: UnitEvidence): JsonValue {
  const hostOperations = actualHostOperations(evidence);
  const { commands, inspections } = partitionedCommandEvidence(evidence.commands);
  return {
    ...(hostOperations.length ? { hostOperations } : {}),
    ...(evidence.orchestration === undefined ? {} : { orchestration: evidence.orchestration }),
    ...sourceReadState(evidence),
    changedPaths: listedPaths(evidence.changedPaths),
    diff: evidence.diff,
    omitted: listedPaths(evidence.omitted),
    ...(evidence.claims === undefined
      ? {}
      : { claims: { kind: evidence.claims.kind, summary: evidence.claims.summary, missingPaths: listedPaths(evidence.claims.missingPaths) } }),
    ...(evidence.gates === undefined
      ? {}
      : { gates: gateEvidence(evidence.gates) }),
    commands,
    ...(inspections === undefined ? {} : { inspections }),
  };
}

/** Keep model-facing projected unit check states comfortably below Jev's 32k normal-context
 * threshold (~23.5k estimated tokens = ~70.5 KB projected JSON ≈ 23k-26k real tokens, leaving
 * headroom for prompt wrapper, criteria, unitQuality, and single-call passage localization). */
const MODEL_EVIDENCE_TARGET_TOKENS = 23_500;
const MODEL_EVIDENCE_TARGET_CHARS = MODEL_EVIDENCE_TARGET_TOKENS * 3;

/** Extract compact windows around cited line ranges from numbered `returnedContent`, falling back to head+tail. */
function excerptCitedLines(content: string, ranges: readonly (readonly [number, number])[], cap: number): string {
  if (content.length <= cap) return content;
  if (ranges.length === 0) return headAndTail(content, cap);
  const rows = content.split('\n');
  const parsed = rows.map(row => {
    const match = /^[ \t]*(\d+)\s*\|/.exec(row);
    return { row, line: match ? Number(match[1]) : null };
  });
  const matchedRows: string[] = [];
  const used = new Set<number>();
  // First pass: exact cited lines (with small +-1 context), spreading budget across distinct ranges.
  const perRangeBudget = Math.max(120, Math.floor(cap / Math.min(ranges.length, 6)));
  let totalChars = 0;
  for (const [start, end] of ranges) {
    let rangeChars = 0;
    let lastIncluded = -2;
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i]!;
      if (item.line === null || item.line < start - 1 || item.line > end + 1) continue;
      if (used.has(i)) continue;
      const lineText = item.row.length > 180 ? `${item.row.slice(0, 177)}...` : item.row;
      if (rangeChars > 0 && rangeChars + lineText.length + 1 > perRangeBudget) break;
      if (totalChars + lineText.length + 1 > cap) break;
      if (matchedRows.length > 0 && i > lastIncluded + 1 && lastIncluded >= 0) {
        matchedRows.push('...');
        totalChars += 4;
      }
      matchedRows.push(lineText);
      used.add(i);
      lastIncluded = i;
      rangeChars += lineText.length + 1;
      totalChars += lineText.length + 1;
    }
    if (totalChars >= cap) break;
  }
  if (matchedRows.length === 0) return headAndTail(content, cap);
  const joined = matchedRows.join('\n');
  return joined.length <= cap ? joined : headAndTail(joined, cap);
}

function compactOrchestrationForModel(
  orchestration: JsonValue | undefined,
  mode: 'peer-inspections' | 'sibling-summaries' | 'integration-compact',
  peerAnswerCap?: number,
): JsonValue | undefined {
  if (!orchestration || typeof orchestration !== 'object' || Array.isArray(orchestration)) return orchestration;
  const planned = orchestration['plannedUnits'];
  let changed = false;
  let nextOrchestration: Record<string, JsonValue> = orchestration;

  if (Array.isArray(planned)) {
    const nextPlanned = planned.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const isDependentOrIntegration = typeof entry['acceptedAnswer'] === 'string';
      let nextEntry: Record<string, JsonValue> = entry;
      let entryChanged = false;

      // Strip noisy peer `tool:*` content-grep / read:inspection dumps from peer commands.
      // On unrelated siblings or tight `integration-compact` budgets, collapse verbose peer
      // command lists (retaining any actual shell exec commands on integration peers).
      if (Array.isArray(nextEntry['commands'])) {
        const cmds = nextEntry['commands'] as JsonValue[];
        if ((!isDependentOrIntegration && mode !== 'peer-inspections')
          || (mode === 'integration-compact' && peerAnswerCap !== undefined && peerAnswerCap <= 2_000)) {
          if (cmds.length > 0) {
            const execOnly = isDependentOrIntegration
              ? cmds.filter(cmd => cmd && typeof cmd === 'object' && !Array.isArray(cmd)
                && typeof cmd['command'] === 'string' && !cmd['command'].startsWith('tool:'))
              : [];
            const { commands: _omit, ...rest } = nextEntry;
            nextEntry = {
              ...rest,
              retainedCommandCount: cmds.length,
              ...(execOnly.length > 0 ? { commands: execOnly } : {}),
            };
            entryChanged = true;
          }
        } else {
          const filtered: JsonValue[] = [];
          const seenInv = new Set<string>();
          for (const cmd of cmds) {
            if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) { filtered.push(cmd); continue; }
            const commandText = cmd['command'];
            const headText = cmd['head'];
            const ok = cmd['success'] !== false;
            if (typeof commandText === 'string' && commandText.startsWith('tool:') && ok) {
              const isInv = commandText.startsWith('tool:find ') && commandText.includes('"mode":"files"') && !commandText.includes('"mode":"content"');
              if (!isInv) { entryChanged = true; continue; }
              const key = typeof headText === 'string' ? headText.trim() : commandText;
              if (seenInv.has(key)) { entryChanged = true; continue; }
              seenInv.add(key);
              if (typeof headText === 'string' && headText.length > 800) {
                filtered.push({ ...cmd, head: headAndTail(headText, 800) });
                entryChanged = true;
                continue;
              }
            }
            filtered.push(cmd);
          }
          if (entryChanged) nextEntry = { ...nextEntry, commands: filtered };
        }
      }

      // Collapse verbose passed sibling `readObservations` (e.g. 76 files from unrelated u3)
      // when over budget so sibling units keep full budget for their own cited sourceReads.
      if (Array.isArray(nextEntry['readObservations'])) {
        const obs = nextEntry['readObservations'] as JsonValue[];
        if (!isDependentOrIntegration && mode !== 'peer-inspections' && obs.length > 0) {
          const { readObservations: _omit, ...rest } = nextEntry;
          nextEntry = { ...rest, readObservationCount: obs.length };
          entryChanged = true;
        } else if (isDependentOrIntegration && mode === 'integration-compact' && obs.length > 12) {
          const { readObservations: _omit, ...rest } = nextEntry;
          if (peerAnswerCap !== undefined && peerAnswerCap <= 1_500) {
            nextEntry = { ...rest, readObservationCount: obs.length };
          } else {
            const paths = obs.flatMap(o => o && typeof o === 'object' && !Array.isArray(o) && typeof o['path'] === 'string' ? [o['path']] : []);
            nextEntry = { ...rest, readObservationCount: obs.length, readObservationPaths: listedPaths(paths) };
          }
          entryChanged = true;
        }
      }

      if (mode === 'integration-compact' && peerAnswerCap !== undefined && typeof nextEntry['acceptedAnswer'] === 'string' && nextEntry['acceptedAnswer'].length > peerAnswerCap) {
        nextEntry = { ...nextEntry, acceptedAnswer: headAndTail(nextEntry['acceptedAnswer'], peerAnswerCap) };
        entryChanged = true;
      }

      if (entryChanged) changed = true;
      return entryChanged ? nextEntry : entry;
    });
    if (changed) nextOrchestration = { ...nextOrchestration, plannedUnits: nextPlanned };
  }

  // On large reviews, strip full file text from `currentFiles` observations when compacting;
  // when still over budget on read-only units (no changed paths), collapse large SHA-256
  // `currentFiles` tables (e.g. 160-220 rows = 8-12 KB of hashes) to a concise summary so
  // cited `sourceReads.returnedContent` gets that budget instead of being wiped to 0.
  if (mode !== 'peer-inspections' && Array.isArray(nextOrchestration['currentFiles'])) {
    const cf = nextOrchestration['currentFiles'] as JsonValue[];
    if (mode === 'integration-compact' && cf.length > 20) {
      const okCount = cf.filter(row => row && typeof row === 'object' && !Array.isArray(row) && row['success'] === true).length;
      changed = true;
      nextOrchestration = {
        ...nextOrchestration,
        currentFiles: {
          representation: 'current-files-summary',
          observedCount: cf.length,
          verifiedCount: okCount,
          meaning: 'Summary of native host current-file observations for this read-only unit; complete per-file hashes remain in the native evidence record.',
        },
      };
    } else {
      let cfChanged = false;
      const nextCf = cf.map(row => {
        if (row && typeof row === 'object' && !Array.isArray(row) && typeof row['text'] === 'string') {
          cfChanged = true;
          const { text: _omit, ...meta } = row;
          return meta;
        }
        return row;
      });
      if (cfChanged) {
        changed = true;
        nextOrchestration = { ...nextOrchestration, currentFiles: nextCf };
      }
    }
  }

  return changed ? nextOrchestration : orchestration;
}

function fitNormalContextEvidence(evidence: UnitEvidence): UnitEvidence {
  let current = evidence;
  // Measure the ACTUAL projected model-facing state (after observationTable compresses
  // `currentFiles`, `reviewInventory`, and `sourceReads`), not raw unprojected JSON where
  // 160-220 `currentFiles` rows inflate size by +35-45 KB before table projection.
  const projectedChars = (candidate: UnitEvidence): number => {
    const parsedReport = parseCompletionReport(candidate.output);
    const effectiveOutput = typeof parsedReport?.finalAnswer === 'string' ? parsedReport.finalAnswer : candidate.output;
    return JSON.stringify({
      output: effectiveOutput,
      evidence: projectCheckEvidence(judgeEvidence(candidate) as CheckState),
    }).length;
  };
  const estimateCurrentTokens = (): number => Math.ceil(projectedChars(current) / 3);

  // Always replace verbose content-grep / `read:inspection` dumps and deduplicate repeated
  // inventories when `sourceReads` already carries actual read files, so `unit-quality` gets
  // clean structural/binary/search ledgers without duplicate or truncated inspection noise.
  // Always compact from raw `evidence.commands` (never re-compacting an already-summarized list).
  if (current.sourceReads?.length && evidence.commands.some(isInspectionReceipt)) {
    current = {
      ...current,
      commands: compactCompletionCommands(evidence.commands, { perInventoryCap: 1_500, totalInventoryCap: 4_500, maxInventories: 3 }),
    };
  }

  if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;

  // Step 0: compact peer orchestration data FIRST:
  // (a) strip noisy peer tool:* inspection dumps,
  // (b) collapse unrelated passed sibling readObservations/commands to counts so one passing
  //     sibling (e.g. 76 reads + 51 commands) never pushes remaining units into 150k-token mode.
  for (const mode of ['peer-inspections', 'sibling-summaries'] as const) {
    const compacted = compactOrchestrationForModel(current.orchestration, mode);
    if (compacted !== undefined && compacted !== current.orchestration) {
      current = { ...current, orchestration: compacted };
      if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
    }
  }

  // Classify sourceReads into line-cited (Tier 1), path-only cited (Tier 2), and uncited (Tier 3).
  const allReadPaths = (current.sourceReads ?? []).map(read => read.path);
  const readInfo = (current.sourceReads ?? []).map(read => {
    const cited = citedRangesForPath(read.path, allReadPaths, current.output);
    const outLower = current.output.toLowerCase();
    const base = read.path.split('/').pop()?.toLowerCase() ?? '';
    const mentioned = cited.mentioned || outLower.includes(read.path.toLowerCase()) || (base.length > 0 && outLower.includes(base));
    return { read, ranges: cited.ranges, mentioned };
  });

  // Step 1: drop `returnedContent` on UNCITED reads FIRST (preserving every path,
  // returnedRanges, and returnedLines for coverage accounting).
  if (readInfo.some(info => info.read.returnedContent && !info.mentioned && info.ranges.length === 0)) {
    current = {
      ...current,
      sourceReads: readInfo.map(info => {
        if (!info.read.returnedContent || info.mentioned || info.ranges.length > 0) return info.read;
        const { returnedContent: _omit, contentKind: _kind, ...meta } = info.read;
        return meta;
      }),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  // Step 2: deduplicate and bound `inspections` BEFORE shrinking cited source code — keep all
  // shell `exec` commands, all failures, and unique deduplicated `mode: "files"` inventories.
  if (evidence.commands.some(isInspectionReceipt)) {
    current = {
      ...current,
      commands: compactCompletionCommands(evidence.commands, { perInventoryCap: 1_500, totalInventoryCap: 4_500, maxInventories: 3 }),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  // Step 3: if still over budget, drop `returnedContent` on path-only mentioned reads (Tier 2)
  // before touching line-cited finding files (Tier 1).
  const hasTier1 = readInfo.some(info => info.read.returnedContent && info.ranges.length > 0);
  if (hasTier1 && readInfo.some(info => info.read.returnedContent && info.ranges.length === 0)) {
    current = {
      ...current,
      sourceReads: (current.sourceReads ?? []).map((read, index) => {
        if (!read.returnedContent || readInfo[index]!.ranges.length > 0) return read;
        const { returnedContent: _omit, contentKind: _kind, ...meta } = read;
        return meta;
      }),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  // Step 4: dynamically allocate the remaining normal-context budget across cited reads using
  // line-targeted excerpts (`excerptCitedLines`) so cited findings KEEP real source lines
  // instead of ever being wiped wholesale to 0.
  const step4Reads = current.sourceReads;
  if (step4Reads?.some(read => read.returnedContent)) {
    const metadataOnlyReads = step4Reads.map(read => {
      if (!read.returnedContent) return read;
      const { returnedContent: _omit, contentKind: _kind, ...meta } = read;
      return meta;
    });
    let fixedChars = projectedChars({ ...current, sourceReads: metadataOnlyReads });
    // Before starving cited source lines, tighten `inspections` first (always from raw
    // `evidence.commands` so inspection counts stay exact, summarizing overlapping `mode: "files"`
    // inventories on huge >80-read units so mid-JSON truncated inventories never crowd out cited code).
    if (MODEL_EVIDENCE_TARGET_CHARS - fixedChars < 24_000 && evidence.commands.some(isInspectionReceipt)) {
      current = {
        ...current,
        commands: compactCompletionCommands(evidence.commands, {
          perInventoryCap: 1_000,
          totalInventoryCap: 2_200,
          maxInventories: 2,
          readSummaryCap: 1_400,
          searchSummaryCap: 800,
          summarizeInventories: step4Reads.length > 80,
        }),
      };
      fixedChars = projectedChars({ ...current, sourceReads: metadataOnlyReads });
    }
    // On large read-only units (160-220 reads), a massive SHA-256 `currentFiles` table can eat
    // 8-12 KB and starve cited `returnedContent`; collapse it to a summary when remaining space
    // for cited source code would otherwise drop below 15 KB.
    if (current.changedPaths.length === 0 && MODEL_EVIDENCE_TARGET_CHARS - fixedChars < 15_000) {
      const compactedCf = compactOrchestrationForModel(current.orchestration, 'integration-compact');
      if (compactedCf !== undefined && compactedCf !== current.orchestration) {
        current = { ...current, orchestration: compactedCf };
        fixedChars = projectedChars({ ...current, sourceReads: metadataOnlyReads });
      }
    }
    const activeIndices = step4Reads
      .map((read, index) => ({ index, read, rangeCount: readInfo[index]!.ranges.length }))
      .filter(entry => Boolean(entry.read.returnedContent));
    // On >80-read units, reads carrying returnedContent are emitted as full plain objects
    // while metadata-only reads are grouped by directory (~85 chars/read structural delta).
    const plainObjectDelta = step4Reads.length > 80 ? activeIndices.length * 85 : 0;
    const remainingChars = Math.max(0, MODEL_EVIDENCE_TARGET_CHARS - fixedChars - plainObjectDelta - 1_200);

    if (activeIndices.length > 0 && remainingChars >= 300) {
      const minUsefulExcerpt = 320;
      let chosen = activeIndices;
      if (Math.floor(remainingChars / chosen.length) < minUsefulExcerpt) {
        // Too many cited files to fit every one at >=280 chars: keep real excerpts on the most
        // heavily cited files rather than wiping all of them to 0.
        const maxFiles = Math.max(1, Math.floor(remainingChars / minUsefulExcerpt));
        chosen = [...activeIndices]
          .sort((a, b) => b.rangeCount - a.rangeCount || a.index - b.index)
          .slice(0, maxFiles);
      }
      const chosenSet = new Set(chosen.map(entry => entry.index));
      // Water-filling allocation: short cited files keep 100% of their returnedContent first and
      // donate their unused share to longer cited files so no normal-context budget is wasted.
      const sortedByLen = [...chosen].sort((a, b) => (a.read.returnedContent?.length ?? 0) - (b.read.returnedContent?.length ?? 0));
      let pool = remainingChars;
      let left = sortedByLen.length;
      const capByIndex = new Map<number, number>();
      for (const entry of sortedByLen) {
        const share = Math.max(minUsefulExcerpt, Math.floor(pool / left));
        const len = entry.read.returnedContent?.length ?? 0;
        const allocated = Math.min(len, share);
        capByIndex.set(entry.index, share);
        pool = Math.max(0, pool - allocated);
        left -= 1;
      }
      current = {
        ...current,
        sourceReads: step4Reads.map((read, index) => {
          if (!read.returnedContent) return read;
          if (!chosenSet.has(index)) {
            const { returnedContent: _omit, contentKind: _kind, ...meta } = read;
            return meta;
          }
          const perFileCap = capByIndex.get(index) ?? minUsefulExcerpt;
          if (read.returnedContent.length <= perFileCap) return read;
          return { ...read, returnedContent: excerptCitedLines(read.returnedContent, readInfo[index]!.ranges, perFileCap) };
        }),
      };
      if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
    }
  }

  // Step 5 (hard normal-context guarantee for huge integration/multi-unit states):
  // compact integration peer observations/answers and tighten inventory/excerpt caps so no
  // unit check ever crosses Jev's 32k normal-context ceiling.
  if (evidence.commands.some(isInspectionReceipt)) {
    current = {
      ...current,
      commands: compactCompletionCommands(evidence.commands, {
        perInventoryCap: 900,
        totalInventoryCap: 2_000,
        maxInventories: 2,
        readSummaryCap: 1_200,
        searchSummaryCap: 700,
        summarizeInventories: (current.sourceReads?.length ?? 0) > 80,
      }),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  for (const peerAnswerCap of [6_000, 3_500, 2_000, 1_200, 600]) {
    const compacted = compactOrchestrationForModel(current.orchestration, 'integration-compact', peerAnswerCap);
    if (compacted !== undefined && compacted !== current.orchestration) {
      current = { ...current, orchestration: compacted };
      if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
    }
  }

  for (const perFileCap of [400, 240]) {
    if (!current.sourceReads?.some(read => read.returnedContent)) break;
    current = {
      ...current,
      sourceReads: current.sourceReads.map((read, index) => read.returnedContent && read.returnedContent.length > perFileCap
        ? { ...read, returnedContent: excerptCitedLines(read.returnedContent, readInfo[index]!.ranges, perFileCap) }
        : read),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  if (estimateCurrentTokens() > MODEL_EVIDENCE_TARGET_TOKENS && current.sourceReads?.some(read => read.returnedContent)) {
    current = {
      ...current,
      sourceReads: current.sourceReads.map(read => {
        if (!read.returnedContent) return read;
        const { returnedContent: _omit, contentKind: _kind, ...meta } = read;
        return meta;
      }),
    };
  }

  return current;
}

/** Avoid duplicating a large `finalAnswer` body inside `completionReport` when it is already
 * supplied verbatim in `output`, keeping integration-unit checks inside Jev's 32k context window. */
function completionReportMetadata(report: NonNullable<ReturnType<typeof parseCompletionReport>>): JsonValue {
  if (typeof report.finalAnswer !== 'string') return report as unknown as JsonValue;
  const { finalAnswer: _dup, ...rest } = report;
  return {
    ...rest,
    finalAnswer: `[supplied verbatim in output (${report.finalAnswer.length} chars)]`,
  } as unknown as JsonValue;
}

/** The judge's whole state, as the judge pattern builds it: `{ goal, output, evidence }`. */
export function judgeState(unit: Pick<ContractUnit, 'goal'>, evidence: UnitEvidence): CheckState {
  const fitted = fitNormalContextEvidence(evidence);
  const report = parseCompletionReport(fitted.output);
  // Downstream native artifact checks consume raw judgeEvidence observations;
  // only this final model-facing state receives the lossless table view.
  const projected = projectCheckEvidence(judgeEvidence(fitted) as CheckState);
  if (typeof report?.finalAnswer === 'string') return { goal: unit.goal, output: report.finalAnswer,
    evidence: { ...projected, completionReport: completionReportMetadata(report),
      deliverySource: { field: 'finalAnswer',
        meaning: 'output is the exact proposed user-facing finalAnswer from the current completion report. The complete parsed report metadata remains supplied for criteria about its fields, supporting work and attribution. Report text is a proposal, never proof of execution or approval.' } } };
  return { goal: unit.goal, output: fitted.output, evidence: projected };
}

/** The quality battery's state (design 4.4). */
export function qualityState(unit: Pick<ContractUnit, 'goal' | 'brief'>, evidence: UnitEvidence): CheckState {
  const fitted = fitNormalContextEvidence(evidence);
  const hostOperations = actualHostOperations(fitted);
  const report = parseCompletionReport(fitted.output);
  const { commands, inspections } = partitionedCommandEvidence(fitted.commands);
  const hasFinalAnswer = typeof report?.finalAnswer === 'string';
  return projectCheckEvidence({
    ...(hostOperations.length ? { hostOperations } : {}),
    ...(fitted.orchestration === undefined ? {} : { orchestration: fitted.orchestration }),
    ...sourceReadState(fitted),
    goal: unit.goal,
    brief: unit.brief,
    changedPaths: listedPaths(fitted.changedPaths),
    diff: fitted.diff,
    omitted: listedPaths(fitted.omitted),
    commands,
    ...(inspections === undefined ? {} : { inspections }),
    // A gate's result shows a claim such as "the tests pass" as well as a command the agent ran.
    ...(fitted.gates === undefined ? {} : { gates: gateEvidence(fitted.gates) }),
    output: hasFinalAnswer ? report.finalAnswer! : fitted.output,
    ...(hasFinalAnswer ? { completionReport: completionReportMetadata(report),
      deliverySource: { field: 'finalAnswer',
        phase: 'candidate-before-native-acceptance-and-publication',
        meaning: 'output is the exact parsed proposed release finalAnswer, not an already published response or proof of performed work. The parsed completion report metadata remains supplied without repeating the full text. The host releases this text only after separate native checks and successful owner publication; the current unit need not perform those future host steps. Every claimed substantive result, read, test or other execution still needs its actual relevant evidence. Internal pending-check metadata is not a claim that task work was omitted; explicit premature claims of native approval remain unsupported. No approval is granted by this state.' } } : {}),
  });
}

/** Estimated tokens of the larger of the two check states for this evidence. */
export function evidenceTokens(unit: Pick<ContractUnit, 'goal' | 'brief'>, evidence: UnitEvidence): number {
  return Math.max(estimateTokens(judgeState(unit, evidence)), estimateTokens(qualityState(unit, evidence)));
}
