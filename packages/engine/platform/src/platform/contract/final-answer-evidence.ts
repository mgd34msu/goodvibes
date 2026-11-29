import { isDeepStrictEqual } from 'node:util';
import type { JsonValue } from '@goodvibes/judgment';
import type { ContractView } from './types.js';
import type { FileChange } from './evidence.js';
import { commandObservation } from './command-observation.js';
import { acceptedResearchIds } from './accepted-research.js';
import { currentFileMatchesText, isCurrentNativeFileObservation } from './current-file-observations.js';

type JsonObject = { [key: string]: JsonValue };
const object = (value: JsonValue | undefined): value is JsonObject => value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value);
const metadata = (value: JsonValue): JsonValue => object(value) && value['operation'] === 'read-current-file'
  ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'text')) : value;

/** The mandatory original-requirements check receives the complete read ledger.
 * Content review retains its actual assessment, scope comparisons, substantive
 * reports and execution bodies. Repeating every already-checked read row here
 * adds no content evidence and can make even a single question impossible to
 * submit. References below are retrieval/provenance, never factual approval. */
export function finalContentEvidence(evidence: JsonObject): JsonObject {
  const host = evidence['orchestration'];
  if (!object(host) || !Array.isArray(host['units'])) return evidence;
  return { ...evidence, orchestration: { ...host, units: host['units'].map(unit => {
    if (!object(unit) || unit['status'] !== 'passed' || typeof unit['id'] !== 'string'
      || !object(unit['latestCheck']) || unit['latestCheck']['result'] !== 'pass'
      || !Array.isArray(unit['latestCheck']['decisionIds']) || !unit['latestCheck']['decisionIds'].length
      || unit['readObservations'] === undefined) return unit;
    return { ...unit, readObservations: {
      representation: 'native-source-accounting-reference',
      source: { storage: 'native-contract-store', contractId: host['contractId'] ?? null, unitId: unit['id'], field: 'readEvidence' },
      projectedObservationsBytes: Buffer.byteLength(JSON.stringify(unit['readObservations'])),
      checkedBy: unit['latestCheck']['id'] ?? null,
    } };
  }), contentAccountingMeaning: 'The separate mandatory original-requirements assessment just received the complete read accounting, including all paths, ranges and attribution. This content view keeps actual source-scope comparisons, complete substantive accepted research, current artifacts, execution receipts and the original-requirements readings. Each native-source-accounting-reference identifies retained source observations and binds their original projection. It is provenance only: a pointer, a successful read or an earlier check does not prove review quality, test execution or this answer. Missing ranges and contrary source observations in the retained comparisons still apply. No current answer, artifact, command outcome, requirement, source comparison or substantive assessment has been shortened.' } };
}

/** Keep every returned-read field while naming repeated columns only once. */
function observationTable(value: JsonValue | undefined, check?: JsonValue): JsonValue {
  if (!Array.isArray(value) || !value.length || !value.every(read => object(read)
    && typeof read['path'] === 'string' && Array.isArray(read['returnedRanges']) && typeof read['returnedLines'] === 'number')) return value ?? [];
  const linked = value.map(read => {
    if (!object(read) || !object(check) || check['result'] !== 'pass' || typeof check['id'] !== 'string'
      || !Array.isArray(check['decisionIds']) || !check['decisionIds'].length || Object.hasOwn(read, 'nativeCheckRef')
      || read['validatedByCheckId'] !== check['id'] || !Array.isArray(read['decisionIds'])
      || !isDeepStrictEqual(read['decisionIds'], check['decisionIds'])) return read;
    const { validatedByCheckId: _checkId, decisionIds: _decisions, ...rest } = read;
    return { ...rest, nativeCheckRef: 'latestCheck' };
  });
  const table = { columns: ['path', 'returnedRanges', 'returnedLines', 'additionalFields'],
    rows: linked.map(read => {
      const record = read as JsonObject;
      const rest = Object.fromEntries(Object.entries(record).filter(([key]) => !['path', 'returnedRanges', 'returnedLines'].includes(key)));
      return [record['path']!, record['returnedRanges']!, record['returnedLines']!, ...(Object.keys(rest).length ? [rest] : [])];
    }),
    meaning: 'Lossless rows of actual returned-read observations for this unit. Expand each row using columns; additionalFields retains the other original fields directly or through the exact nativeCheckRef described by readValidationReferenceMeaning. An absent fourth column means no additional fields. Ranges and attribution are unchanged. A returned read is not semantic approval or test execution.' };
  return JSON.stringify(table).length < JSON.stringify(linked).length ? table : linked;
}

/** Root-to-unit links can reuse the identical criterion already supplied below. */
function criterionLinks(value: JsonValue, units: readonly JsonObject[]): JsonValue {
  if (!Array.isArray(value)) return value;
  const byId = new Map<string, JsonObject | null>();
  for (const unit of units) if (Array.isArray(unit['criteria'])) for (const criterion of unit['criteria']) {
    if (!object(criterion) || typeof criterion['id'] !== 'string') continue;
    const id = criterion['id'];
    if (!byId.has(id)) byId.set(id, criterion);
    else {
      const previous = byId.get(id);
      if (previous && !isDeepStrictEqual(previous, criterion)) byId.set(id, null);
    }
  }
  return value.map(row => !object(row) || !Array.isArray(row['servedBy']) ? row : { ...row,
    servedBy: row['servedBy'].map(criterion => {
      if (!object(criterion) || typeof criterion['id'] !== 'string') return criterion;
      const source = byId.get(criterion['id']);
      return source && isDeepStrictEqual(source, criterion) ? { criterionRef: criterion['id'] } : criterion;
    }) });
}

/** Historical command bodies stay addressable; current claims and failures keep
 * their full primary receipts in the review itself. */
function commandView(contract: Pick<ContractView, 'id' | 'units'>, value: JsonValue | undefined, text: string | undefined): JsonValue {
  if (text === undefined || !Array.isArray(value)) return value ?? [];
  // Bucket by the existing execution ID; compare complete observations before
  // replacing any body. IDs alone never establish that receipts are identical.
  const retained = new Map<string, { observation: ReturnType<typeof commandObservation>; source: JsonValue }[]>();
  for (const unit of contract.units) for (const [index, receipt] of (unit.commandEvidence ?? []).entries()) {
    if (typeof receipt.callId !== 'string') continue;
    const matches = retained.get(receipt.callId) ?? [];
    matches.push({ observation: commandObservation(receipt),
      source: { storage: 'native-contract-store', contractId: contract.id, unitId: unit.id, field: 'commandEvidence', index } });
    retained.set(receipt.callId, matches);
  }
  return value.map(receipt => {
    const isSuccessfulExec = receipt && object(receipt) && receipt['executionSucceeded'] === true && receipt['exitCode'] === 0;
    const isSuccessfulInspection = receipt && object(receipt) && typeof receipt['command'] === 'string' && receipt['command'].startsWith('tool:');
    if (!object(receipt) || typeof receipt['callId'] !== 'string' || (!isSuccessfulExec && !isSuccessfulInspection)
      || receipt['success'] !== true || typeof receipt['command'] !== 'string'
      || typeof receipt['head'] !== 'string') return receipt;
    const id = receipt['callId'];
    if (new RegExp('(?<![\\w.-])' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-]|\\.[\\w-])').test(text)) return receipt;
    const bodySource = retained.get(id)?.findLast(entry => isDeepStrictEqual(entry.observation, receipt))?.source;
    if (!bodySource) return receipt;
    const { command, head, stderr, sourceCapture, ...identity } = receipt;
    return { ...identity, observationKind: 'retained-command-receipt-index',
      commandBytes: Buffer.byteLength(command), stdoutBytes: Buffer.byteLength(head),
      ...(typeof stderr === 'string' ? { stderrBytes: Buffer.byteLength(stderr) } : {}),
      ...(sourceCapture === undefined ? {} : { sourceCapture: object(sourceCapture)
        ? Object.fromEntries(Object.entries(sourceCapture).filter(([key]) => key !== 'meaning')) : sourceCapture }), bodySource };
  });
}

/** Current artifact text comes from an actual current host read, or an admitted,
 * previously checked read matching its bytes. Exact diffs preserve other changes.
 * Scoped native receipts compose retained work; no root is auto-passed. */
export function finalAnswerEvidence(contract: Pick<ContractView, 'id' | 'ask' | 'units'>, evidence: JsonObject, summaries: JsonValue, changes: readonly FileChange[] = [], currentOutput?: string) {
  const host = evidence['orchestration'];
  if (!object(host) || !Array.isArray(host['currentFiles'])) return undefined;
  const files = host['currentFiles'].filter(object);
  if (!files.length || files.some(file => file['success'] !== true || typeof file['binary'] !== 'boolean' || !isCurrentNativeFileObservation(file))) return undefined;
  const artifacts: { path: string; observationId: string; sha256?: string; sourceUnitId?: string; sourceCheckId?: string; content: string; decisionIds: string[] }[] = [];
  const currentChanges: { path: string; observationId: string; sha256?: string; diff: string }[] = [];
  for (const file of files) {
    if (file['binary'] === true) continue;
    if (typeof file['path'] !== 'string' || typeof file['observationId'] !== 'string') return undefined;
    const reference = { observationId: file['observationId'], ...(typeof file['sha256'] === 'string' ? { sha256: file['sha256'] } : {}) };
    if (file['operation'] === 'read-current-file' && file['source'] === 'native-host-filesystem' && typeof file['text'] === 'string') {
      if (!currentFileMatchesText(file, file['text'])) return undefined;
      // The artifact names its current-file row by path and observation id; the row itself is in orchestration.currentFiles once.
      artifacts.push({ path: file['path'], ...reference, content: file['text'], decisionIds: [] });
      continue;
    }
    let found: typeof artifacts[number] | undefined;
    for (const unit of [...contract.units].reverse()) {
      const check = unit.checks.at(-1);
      if (unit.status !== 'passed' || check?.result !== 'pass' || check.decisionIds.length === 0) continue;
      for (const read of unit.readEvidence ?? []) {
        if (read.contentKind !== 'declared-reference' || read.returnedContent === undefined
          || !(read.path === file['path'] || read.path.endsWith('/' + file['path']))) continue;
        const text = read.returnedContent.split('\n').map(line => line.replace(/^\s*\d+\s*\| ?/, '')).join('\n');
        if (![text, text + '\n', text.replace(/\n$/, '')].some(value => currentFileMatchesText(file, value))) continue;
        found = { path: file['path'], ...reference, sourceUnitId: unit.id,
          sourceCheckId: check.id, content: read.returnedContent, decisionIds: [...check.decisionIds] };
        break;
      }
      if (found) break;
    }
    // Keep the actual native diff when an auxiliary file was read without
    // retained full contents. Never omit a change or invent its current text.
    if (!found) {
      const change = changes.find(change => change.path === file['path'] && change.diff.trim().length > 0);
      if (!change || typeof evidence['diff'] !== 'string' || !evidence['diff'].includes(change.diff)) return undefined;
      currentChanges.push({ path: file['path'], ...reference, diff: change.diff });
      continue;
    }
    artifacts.push(found);
  }
  if ((!artifacts.length && !currentChanges.length) || files.some(file => !isCurrentNativeFileObservation(file))) return undefined;
  const artifactPaths = new Set(files.flatMap(file => typeof file['path'] === 'string' ? [file['path']] : []));
  const researchIds = acceptedResearchIds(contract, artifactPaths);
  const units = Array.isArray(host['units']) ? host['units'].filter(object).map(unit => {
    const source = contract.units.find(source => source.id === unit['id']);
    const retainedResult = source && researchIds.has(source.id)
      && unit['acceptedAnswer'] === (source.answer ?? '');
    return {
    id: unit['id'] ?? null, goal: unit['goal'] ?? null, status: unit['status'] ?? null, dependsOn: unit['dependsOn'] ?? [],
    criteria: unit['criteria'] ?? null, latestCheck: unit['latestCheck'] ?? null,
    ...(retainedResult ? { acceptedAnswer: source.answer ?? '' } : {}),
    acceptedAnswerSource: { storage: 'native-contract-store', contractId: host['contractId'] ?? null, unitId: unit['id'] ?? null, field: 'answer' },
    readObservations: observationTable(unit['readObservations'], unit['latestCheck']),
  }; }) : [];
  const view: JsonObject = {
    originalRequest: contract.ask,
    fullSourceEvidence: { storage: 'native-contract-store', contractId: contract.id,
      meaning: 'References to the complete native evidence prepared for this decision before projection. Its source records remain in the owned contract, accepted unit answers and read observations, command/check records, task evidence and checked tree. The view below carries current primary artifacts/diffs, every scoped native criterion/check/read range, complete accepted research results with non-artifact source observations, referenced execution bodies, all failures and unknown child outcomes, and complete gates. Unreferenced successful command bodies remain available at their exact native storage references and are not execution proof for an unshown claim. Earlier verdicts establish only their checked scope. These source references grant no approval and do not replace judging every original root requirement.' },
    currentArtifacts: artifacts,
    currentTextualChanges: currentChanges,
    hostOperations: Array.isArray(evidence['hostOperations']) ? evidence['hostOperations'].map(metadata) : [],
    commands: commandView(contract, evidence['commands'], currentOutput === undefined ? undefined
      : currentOutput + '\n' + artifacts.map(artifact => artifact.content).join('\n')),
    commandEvidenceMeaning: 'A retained-command-receipt-index preserves an actual successful child execution identity whose id is not referenced by the current answer or artifacts. Its complete command/result remain at the exact bodySource, selected only after comparing every observation field with that retained receipt. Indexed command bodies are not supplied here; metadata or previous acceptance cannot prove an unshown purpose or execution result. Referenced executions, failures, unknown child outcomes and receipts without an exact native source remain in full.',
    gates: evidence['gates'] ?? [],
    criteria: criterionLinks(object(summaries) ? summaries['checks'] ?? summaries : summaries, units),
    criteriaReferenceMeaning: 'A servedBy criterionRef resolves by exact id to orchestration.units[].criteria, including its complete literal text and recorded verdict. Only identical complete criterion values are referenced; conflicting or additional fields remain inline. All original root criteria remain separately supplied unchanged. These references are native evidence links, not new approval.',
    readValidationReferenceMeaning: 'A read observation with nativeCheckRef=latestCheck retains its original validation through the enclosing unit latestCheck: expand validatedByCheckId from latestCheck.id and decisionIds from latestCheck.decisionIds. Only exact matches to that actual passed check are referenced. Read contents, digests, byte counts, paths, ranges and unit attribution remain unchanged. This is provenance for earlier reads, not approval of the current answer.',
    orchestration: { contractId: host['contractId'] ?? null, planChecks: host['planChecks'] ?? [],
      ...(host['readingRules'] === undefined ? {} : { readingRules: host['readingRules'] }),
      ...(host['reviewInventory'] === undefined ? {} : { reviewInventory: host['reviewInventory'] }),
      currentAnswerSource: host['currentAnswerSource'] ?? null,
      repairPlanAdmissions: host['repairPlanAdmissions'] ?? [], referenceOperations: host['referenceOperations'] ?? [],
      sourceReferenceComparisons: host['sourceReferenceComparisons'] ?? [], sourceJsonReferenceComparisons: host['sourceJsonReferenceComparisons'] ?? [],
      currentValidation: host['currentValidation'] ?? null, groups: host['groups'] ?? [], units,
      createdAt: host['createdAt'] ?? null, origin: host['origin'] ?? null,
      ownerPriorReads: host['ownerPriorReads'] ?? null,
      inputGeneration: host['inputGeneration'] ?? null, firstUnitStartedAt: host['firstUnitStartedAt'] ?? null,
      currentFiles: host['currentFiles'].map(metadata), privateArtifacts: host['privateArtifacts'] ?? [],
      historicalContextSource: { storage: 'native-contract-store', contractId: host['contractId'] ?? contract.id, field: 'taskEvidence' },
      meaning: 'Current artifact contents are complete actual host filesystem reads bound to their original bytes and physical owner, or retained successful worker reads matching those exact bytes and their real passed native checks. An observation ID only names its native read; copied labels are not proof. An artifact without sourceUnitId comes from a fresh host read for this review (its row in currentFiles), never a worker inspection, execution or earlier acceptance. The native reviewer must judge those actual contents now. Current textual changes retain the exact native-collected diff already supplied in the original evidence beside a fresh original file observation; a diff does not establish unchanged whole-file contents or semantic approval. No textual change is omitted. Prior native checks establish only their checked scope; they do not approve this new answer or later changes. Every original requirement remains unchanged in the separate mandatory fulfillment check. Complete source records remain retained. Historical task progress and superseded answer drafts are not the current final answer.',
    },
  };
  return files.every(isCurrentNativeFileObservation) ? { evidence: view, artifacts } : undefined;
}
