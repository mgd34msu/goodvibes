import { commandJsonOrText as jsonOrText } from '@goodvibes/engine/terminal-shell/cli-output';
import { commandArgsWithLiteralMarker } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  type MemoryBundle,
  type MemoryClass,
  type MemoryLink,
  type MemoryRecord,
  type MemoryReviewState,
  type MemoryScope,
  type MemorySearchFilter,
  type MemorySemanticSearchResult,
  type ProvenanceLink,
  type ProvenanceLinkKind,
} from '@goodvibes/engine/platform/platform/state';
import { assertNoSecretLikeMemoryText } from '@goodvibes/engine/terminal-shell/agent-turn/memory-safety';
import { formatAgentRecordReference, formatAgentRecordReviewState } from '@goodvibes/engine/terminal-shell/agent-turn/record-labels';
import type { CliCommandOutput } from './types.ts';
import type { CliCommandRuntime } from './management.ts';
// Which store a command uses (the host's over the wire, or this machine's file) is decided once there.
import { MemoryHostUnavailableError, withMemoryCommandStore, type MemoryCommandStore } from './memory-command-access.ts';
export { withMemory } from './memory-command-access.ts';
import { appendTemporalLabel } from './temporal-label.ts';

const VALID_CLASSES: readonly MemoryClass[] = [
  'decision',
  'constraint',
  'incident',
  'pattern',
  'fact',
  'risk',
  'runbook',
  'architecture',
  'ownership',
];
const VALID_SCOPES: readonly MemoryScope[] = ['session', 'project', 'team'];
export const VALID_REVIEW_STATES: readonly MemoryReviewState[] = ['fresh', 'reviewed', 'stale', 'contradicted'];
const VALID_PROVENANCE_KINDS: readonly ProvenanceLinkKind[] = ['session', 'turn', 'task', 'event', 'file'];
/** The options the memory command reads with a value; the CLI catalog declares its memory entry from this list. */
export const MEMORY_VALUE_OPTIONS: readonly string[] = [
  'by',
  'cls',
  'confidence',
  'detail',
  'file',
  'label',
  'limit',
  'reason',
  'review-state',
  'scope',
  'session',
  'summary',
  'tags',
  'task',
  'turn',
];
/** The options the memory command reads as bare flags. */
export const MEMORY_FLAG_OPTIONS: readonly string[] = ['semantic', 'vector', 'yes'];
const VALUE_OPTIONS: ReadonlySet<string> = new Set(MEMORY_VALUE_OPTIONS);
const MEMORY_VALUED_FLAGS: ReadonlySet<string> = new Set(MEMORY_VALUE_OPTIONS.map((name) => `--${name}`));

function extractMemorySubcommand(args: readonly string[]): {
  readonly sub: string | undefined;
  readonly rest: readonly string[];
  readonly hasLiteralAfterMissingSub: boolean;
} {
  let ddIndex = -1;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') {
      ddIndex = i;
      break;
    }
    if (!token.startsWith('--')) {
      return { sub: token, rest: [...args.slice(0, i), ...args.slice(i + 1)], hasLiteralAfterMissingSub: false };
    }
    if (token.includes('=')) continue;
    if (MEMORY_VALUED_FLAGS.has(token)) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) i += 1;
    }
  }
  return { sub: undefined, rest: args, hasLiteralAfterMissingSub: ddIndex >= 0 && ddIndex + 1 < args.length };
}
interface CommandSuccess<TData> {
  readonly ok: true;
  readonly kind: string;
  readonly data: TData;
}

interface CommandFailure {
  readonly ok: false;
  readonly kind: string;
  readonly error: string;
}

export interface ParsedOptions {
  readonly values: ReadonlyMap<string, string>;
  readonly flags: ReadonlySet<string>;
  readonly positionals: readonly string[];
}

export interface MemoryListData {
  readonly path: string;
  readonly records: readonly MemoryRecord[];
  readonly filter: MemorySearchFilter;
}

export interface MemorySearchData extends MemoryListData {
  readonly semantic: boolean;
  readonly semanticResults: readonly MemorySemanticSearchResult[];
}

export function success<TData>(runtime: CliCommandRuntime, kind: string, data: TData, text: string): CliCommandOutput {
  const value: CommandSuccess<TData> = { ok: true, kind, data };
  return { output: jsonOrText(runtime, value, text), exitCode: 0 };
}

export function failure(runtime: CliCommandRuntime, kind: string, error: string, exitCode: number): CliCommandOutput {
  const value: CommandFailure = { ok: false, kind, error };
  return {
    output: runtime.cli.flags.outputFormat === 'json' ? JSON.stringify(value, null, 2) : error,
    exitCode,
  };
}

export function parseOptions(args: readonly string[]): ParsedOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (arg === '--') {
      positionals.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const equalIndex = arg.indexOf('=');
    const rawName = equalIndex >= 0 ? arg.slice(2, equalIndex) : arg.slice(2);
    const name = rawName.trim();
    if (!name) continue;
    if (equalIndex >= 0) {
      values.set(name, arg.slice(equalIndex + 1));
      continue;
    }
    if (VALUE_OPTIONS.has(name)) {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        values.set(name, next);
        index += 1;
        continue;
      }
    }
    flags.add(name);
  }
  return { values, flags, positionals };
}

export function optionValue(options: ParsedOptions, name: string): string | undefined {
  const value = options.values.get(name);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function hasFlag(options: ParsedOptions, name: string): boolean {
  return options.flags.has(name);
}

export function csvOption(options: ParsedOptions, name: string): readonly string[] | undefined {
  const value = optionValue(options, name);
  if (value === undefined) return undefined;
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseLimit(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 1) throw new MemoryUsageError('--limit must be a positive integer.');
  return Math.min(parsed, 200);
}

export function parseConfidence(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 100) throw new MemoryUsageError('--confidence must be an integer from 0 to 100.');
  return parsed;
}

function isMemoryClass(value: string): value is MemoryClass {
  return VALID_CLASSES.includes(value as MemoryClass);
}

function isMemoryScope(value: string): value is MemoryScope {
  return VALID_SCOPES.includes(value as MemoryScope);
}

export function isReviewState(value: string): value is MemoryReviewState {
  return VALID_REVIEW_STATES.includes(value as MemoryReviewState);
}

function isProvenanceKind(value: string): value is ProvenanceLinkKind {
  return VALID_PROVENANCE_KINDS.includes(value as ProvenanceLinkKind);
}

export function requireClass(value: string | undefined): MemoryClass {
  if (!value || !isMemoryClass(value)) throw new MemoryUsageError(`Invalid memory class "${value ?? ''}". Valid values ${VALID_CLASSES.join(', ')}`);
  return value;
}

export function requireScope(value: string | undefined): MemoryScope {
  if (!value || !isMemoryScope(value)) throw new MemoryUsageError(`Invalid memory scope "${value ?? ''}". Valid values ${VALID_SCOPES.join(', ')}`);
  return value;
}

export function optionalScope(value: string | undefined): MemoryScope | undefined {
  if (value === undefined) return undefined;
  return requireScope(value);
}

function optionalClass(value: string | undefined): MemoryClass | undefined {
  if (value === undefined) return undefined;
  return requireClass(value);
}

function timestamp(value: number): string {
  return new Date(value).toISOString().slice(0, 19).replace('T', ' ');
}

// Subcommands that change memory. Only these save a local file, and only these
// are refused when the configured host is another machine that did not answer.
const WRITING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'add', 'create', 'edit', 'review', 'stale', 'contradict', 'contradicted', 'promote', 'link',
  'delete', 'remove', 'rm', 'import', 'handoff-import',
]);

function isWritingSubcommand(normalized: string, rest: readonly string[]): boolean {
  if (normalized === 'vector' || normalized === 'vectors') {
    const { sub: vectorSub, hasLiteralAfterMissingSub } = extractMemorySubcommand(rest);
    return !hasLiteralAfterMissingSub && (vectorSub ?? 'status').toLowerCase() === 'rebuild';
  }
  return WRITING_SUBCOMMANDS.has(normalized);
}

/** The store line a listing prints: says when a configured host did not answer and this machine's file was read instead. */
function storeLine(store: MemoryCommandStore): string {
  return store.hostUnanswered ? `${store.label} (connected host ${store.hostUnanswered} did not answer; this machine's store)` : store.label;
}

function renderRecordLine(record: MemoryRecord, semanticEntry?: MemorySemanticSearchResult): string {
  const tags = record.tags.length > 0 ? `  tags ${record.tags.join(', ')}` : '';
  const score = semanticEntry ? `  similarity ${Math.round(semanticEntry.similarity * 100)}%` : '';
  return `  ${record.id}  ${record.scope}/${record.cls}  ${formatAgentRecordReviewState(record.reviewState)}  ${record.confidence}%${score}${tags}  ${record.summary}`;
}

export function renderRecordList(
  title: string,
  path: string,
  records: readonly MemoryRecord[],
  semanticResults: readonly MemorySemanticSearchResult[] = [],
): string {
  if (records.length === 0) {
    return [
      title,
      `  store ${path}`,
      '  No Agent memory records found.',
      '  Add one with: goodvibes-agent memory add fact "Useful durable fact" --scope project',
    ].join('\n');
  }
  return [
    `${title} (${records.length})`,
    `  store ${path}`,
    ...records.map((record) =>
      renderRecordLine(
        record,
        semanticResults.find((entry) => entry.record.id === record.id),
      ),
    ),
  ].join('\n');
}

export function renderRecord(record: MemoryRecord, links: readonly MemoryLink[]): string {
  return [
    `Memory ${record.id}`,
    `  scope: ${record.scope}`,
    `  class: ${record.cls}`,
    `  review: ${formatAgentRecordReviewState(record.reviewState)}`,
    `  confidence: ${record.confidence}`,
    `  tags: ${record.tags.join(', ') || '(none)'}`,
    `  created: ${appendTemporalLabel(timestamp(record.createdAt), record.createdAt)}`,
    `  updated: ${appendTemporalLabel(timestamp(record.updatedAt), record.updatedAt)}`,
    record.reviewedAt
      ? `  reviewed: ${appendTemporalLabel(timestamp(record.reviewedAt), record.reviewedAt)}${record.reviewedBy ? ` by ${record.reviewedBy}` : ''}`
      : '',
    record.staleReason ? `  stale reason: ${record.staleReason}` : '',
    '',
    record.summary,
    record.detail ? `\n${record.detail}` : '',
    record.provenance.length > 0 ? '\nProvenance' : '',
    ...record.provenance.map((entry) => `  ${formatAgentRecordReference(entry)}`),
    links.length > 0 ? '\nLinks' : '',
    ...links.map((link) => `  ${link.fromId} -> ${link.toId} [${link.relation}]`),
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');
}

export function filterFromOptions(options: ParsedOptions, defaultLimit: number): MemorySearchFilter {
  const filter: MemorySearchFilter = {
    limit: parseLimit(optionValue(options, 'limit'), defaultLimit),
  };
  const scope = optionalScope(optionValue(options, 'scope'));
  const cls = optionalClass(optionValue(options, 'cls'));
  const tags = csvOption(options, 'tags');
  if (scope !== undefined) filter.scope = scope;
  if (cls !== undefined) filter.cls = cls;
  if (tags !== undefined) filter.tags = [...tags];
  return filter;
}

/**
 * A handoff bundle moves records between machines, so it carries all of the
 * selected ones. The 200 cap exists to keep `list` and `search` readable; an
 * explicit `--limit` still narrows an export, but nothing is cut silently.
 */
export function exportFilterFromOptions(options: ParsedOptions): MemorySearchFilter {
  const filter = filterFromOptions(options, 200);
  delete filter.limit;
  const requested = optionValue(options, 'limit');
  if (requested !== undefined) {
    const parsed = Number.parseInt(requested, 10);
    if (!Number.isInteger(parsed) || parsed < 1) throw new MemoryUsageError('--limit must be a positive integer.');
    filter.limit = parsed;
  }
  return filter;
}

function addProvenance(provenance: ProvenanceLink[], kind: ProvenanceLinkKind, ref: string | undefined): void {
  if (ref !== undefined && ref.trim().length > 0) provenance.push({ kind, ref: ref.trim() });
}

export function provenanceFromOptions(options: ParsedOptions): readonly ProvenanceLink[] {
  const provenance: ProvenanceLink[] = [];
  addProvenance(provenance, 'session', optionValue(options, 'session'));
  addProvenance(provenance, 'turn', optionValue(options, 'turn'));
  addProvenance(provenance, 'task', optionValue(options, 'task'));
  addProvenance(provenance, 'file', optionValue(options, 'file'));
  if (provenance.length === 0) provenance.push({ kind: 'event', ref: 'Command' });
  return provenance;
}

function usage(): string {
  return [
    'Usage: goodvibes-agent memory <subcommand>',
    '  list [class] [--scope <session|project|team>] [--limit <n>]',
    '  search <query> [--semantic] [--cls <class>] [--scope <scope>] [--limit <n>]',
    '  add <class> <summary> [--scope <scope>] [--detail <text>] [--tags a,b] [--confidence <0-100>] [--review-state <state>] [--session <id>] [--turn <id>] [--task <id>] [--file <path>]',
    '  show <id>',
    '  edit <id> [--summary <text>] [--detail <text>] [--tags a,b] [--scope <scope>] --yes',
    '  queue [limit]',
    '  review <id> <fresh|reviewed|stale|contradicted> [--confidence <0-100>] [--by <name>] [--reason <text>]',
    '  stale <id> <reason>',
    '  contradict <id> <reason>',
    '  promote <id> <session|project|team> --yes',
    '  link <fromId> <toId> <relation> --yes',
    '  delete <id> --yes',
    '  export <path> [--scope <scope>] [--cls <class>] --yes',
    '  import <path> --yes',
    '  handoff-inspect <path>',
    '  vector [status|doctor|rebuild]',
    '',
    'Agent memory is local to GoodVibes Agent and never falls back to default knowledge or non-Agent knowledge segments.',
  ].join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isProvenanceLink(value: unknown): value is ProvenanceLink {
  if (!isRecord(value)) return false;
  return typeof value.ref === 'string' && typeof value.kind === 'string' && isProvenanceKind(value.kind);
}

function isMemoryRecord(value: unknown): value is MemoryRecord {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.scope === 'string' &&
    isMemoryScope(value.scope) &&
    typeof value.cls === 'string' &&
    isMemoryClass(value.cls) &&
    typeof value.summary === 'string' &&
    (value.detail === undefined || typeof value.detail === 'string') &&
    isStringArray(value.tags) &&
    Array.isArray(value.provenance) &&
    value.provenance.every(isProvenanceLink) &&
    typeof value.reviewState === 'string' &&
    isReviewState(value.reviewState) &&
    typeof value.confidence === 'number' &&
    typeof value.createdAt === 'number' &&
    typeof value.updatedAt === 'number'
  );
}

function isMemoryLink(value: unknown): value is MemoryLink {
  if (!isRecord(value)) return false;
  return (
    typeof value.fromId === 'string' &&
    typeof value.toId === 'string' &&
    typeof value.relation === 'string' &&
    typeof value.createdAt === 'number'
  );
}

function isMemoryBundle(value: unknown): value is MemoryBundle {
  if (!isRecord(value)) return false;
  return (
    value.schemaVersion === 'v1' &&
    typeof value.exportedAt === 'number' &&
    (value.scope === 'all' || (typeof value.scope === 'string' && isMemoryScope(value.scope))) &&
    typeof value.recordCount === 'number' &&
    typeof value.linkCount === 'number' &&
    Array.isArray(value.records) &&
    value.records.every(isMemoryRecord) &&
    Array.isArray(value.links) &&
    value.links.every(isMemoryLink)
  );
}

export function readBundle(path: string): MemoryBundle {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  if (!isMemoryBundle(parsed)) throw new Error('Invalid Agent memory bundle.');
  for (const record of parsed.records) {
    assertNoSecretLikeMemoryText([
      record.summary,
      record.detail ?? '',
      ...record.tags,
      ...record.provenance.map((entry) => `${entry.kind}:${entry.ref} ${entry.label ?? ''}`),
    ]);
  }
  return parsed;
}

export function resolvePath(runtime: CliCommandRuntime, path: string): string {
  return resolve(runtime.workingDirectory, path);
}

export function writeBundle(path: string, bundle: MemoryBundle): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`);
}

function renderBundleInspection(path: string, bundle: MemoryBundle): string {
  return [
    'Agent memory handoff bundle',
    `  path ${path}`,
    `  scope ${bundle.scope}`,
    `  records ${bundle.recordCount}`,
    `  links ${bundle.linkCount}`,
    ...bundle.records
      .slice(0, 20)
      .map(
        (record) => `  ${record.id} ${record.scope}/${record.cls} ${formatAgentRecordReviewState(record.reviewState)} ${record.summary}`,
      ),
    bundle.records.length > 20 ? `  ... ${bundle.records.length - 20} more` : '',
  ]
    .filter((line): line is string => Boolean(line))
    .join('\n');
}

/** A thrown usage error from the shared option parsers (class, scope, limit, confidence). */
class MemoryUsageError extends Error {
  override readonly name = 'MemoryUsageError';
}

function errorOutput(runtime: CliCommandRuntime, error: unknown): CliCommandOutput {
  if (error instanceof MemoryHostUnavailableError) return failure(runtime, 'connected_host_unavailable', error.message, 1);
  const message = error instanceof Error ? error.message : String(error);
  return failure(runtime, 'agent.memory.error', message, error instanceof MemoryUsageError ? 2 : 1);
}

async function handleList(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const positionalClass = options.positionals[0];
  const filter = filterFromOptions(options, 50);
  if (positionalClass !== undefined) filter.cls = requireClass(positionalClass);
  // A listing has no query: a literal read on either store, nothing ranked.
  const records = await store.access.list(filter);
  const data: MemoryListData = { path: store.label, records, filter };
  return success(runtime, 'agent.memory.list', data, renderRecordList('Agent memory', storeLine(store), records));
}

async function handleSearch(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const query = options.positionals.join(' ').trim();
  if (!query)
    return failure(
      runtime,
      'invalid_memory_command',
      'Usage: goodvibes-agent memory search <query> [--semantic] [--cls <class>] [--scope <scope>] [--limit <n>]',
      2,
    );
  const filter = filterFromOptions(options, 20);
  filter.query = query;
  const semantic = hasFlag(options, 'semantic') || hasFlag(options, 'vector');
  if (semantic) filter.semantic = true;
  const semanticResults = semantic ? await store.access.searchSemantic(filter) : [];
  const records = semantic ? semanticResults.map((entry) => entry.record) : (await store.access.honestSearch(filter)).records;
  const data: MemorySearchData = { path: store.label, records, filter, semantic, semanticResults };
  return success(
    runtime,
    'agent.memory.search',
    data,
    renderRecordList(`Agent memory matching "${query}"`, storeLine(store), records, semanticResults),
  );
}

async function handleAdd(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const [classRaw, ...summaryParts] = options.positionals;
  const cls = requireClass(classRaw);
  const summary = summaryParts.join(' ').trim();
  if (!summary)
    return failure(
      runtime,
      'invalid_memory_command',
      'Usage: goodvibes-agent memory add <class> <summary> [--scope <scope>] [--detail <text>] [--tags a,b] [--confidence <0-100>] [--review-state <state>] [--session <id>] [--turn <id>] [--task <id>] [--file <path>]',
      2,
    );
  const detail = optionValue(options, 'detail');
  const tags = csvOption(options, 'tags');
  assertNoSecretLikeMemoryText([summary, detail ?? '', ...(tags ?? [])]);
  const reviewState = optionValue(options, 'review-state');
  if (reviewState !== undefined && !isReviewState(reviewState)) {
    return failure(
      runtime,
      'invalid_memory_command',
      `Invalid review state "${reviewState}". Valid values ${VALID_REVIEW_STATES.join(', ')}`,
      2,
    );
  }
  const record = await store.access.add({
    scope: optionalScope(optionValue(options, 'scope')) ?? 'project',
    cls,
    summary,
    detail,
    tags: tags === undefined ? undefined : [...tags],
    provenance: [...provenanceFromOptions(options)],
    review: {
      state: reviewState,
      confidence: parseConfidence(optionValue(options, 'confidence')),
      reviewedBy: optionValue(options, 'by'),
    },
  });
  return success(runtime, 'agent.memory.add', record, ['Agent memory added', `  id ${record.id}`].join('\n'));
}

async function handleShow(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const id = options.positionals[0];
  if (!id) return failure(runtime, 'invalid_memory_command', 'Usage: goodvibes-agent memory show <id>', 2);
  const record = await store.access.get(id);
  if (!record) return failure(runtime, 'memory_not_found', `Memory record not found ${id}`, 1);
  const links = await store.access.linksFor(id);
  return success(runtime, 'agent.memory.show', { record, links }, renderRecord(record, links));
}

async function handleQueue(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const limit = parseLimit(options.positionals[0] ?? optionValue(options, 'limit'), 10);
  const records = await store.access.reviewQueue(limit);
  return success(
    runtime,
    'agent.memory.queue',
    { path: store.label, records, limit },
    renderRecordList('Agent memory review queue', storeLine(store), records),
  );
}

async function handleReview(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const [id, stateRaw] = options.positionals;
  if (!id || !stateRaw || !isReviewState(stateRaw)) {
    return failure(
      runtime,
      'invalid_memory_command',
      `Usage: goodvibes-agent memory review <id> <${VALID_REVIEW_STATES.join('|')}> [--confidence <0-100>]`,
      2,
    );
  }
  const record = await store.access.updateReview(id, {
    state: stateRaw,
    confidence: parseConfidence(optionValue(options, 'confidence')),
    reviewedBy: optionValue(options, 'by') ?? 'operator',
    staleReason: optionValue(options, 'reason'),
  });
  if (!record) return failure(runtime, 'memory_not_found', `Memory record not found ${id}`, 1);
  return success(
    runtime,
    'agent.memory.review',
    record,
    [
      'Agent memory reviewed',
      `  id ${record.id}`,
      `  review ${formatAgentRecordReviewState(record.reviewState)}`,
      `  confidence ${record.confidence}%`,
    ].join('\n'),
  );
}

async function handleReviewShortcut(
  runtime: CliCommandRuntime,
  store: MemoryCommandStore,
  state: Extract<MemoryReviewState, 'stale' | 'contradicted'>,
  args: readonly string[],
): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const [id, ...reasonParts] = options.positionals;
  if (!id || reasonParts.length === 0) {
    return failure(
      runtime,
      'invalid_memory_command',
      `Usage: goodvibes-agent memory ${state === 'stale' ? 'stale' : 'contradict'} <id> <reason>`,
      2,
    );
  }
  const record = await store.access.updateReview(id, {
    state,
    reviewedBy: 'operator',
    staleReason: reasonParts.join(' '),
  });
  if (!record) return failure(runtime, 'memory_not_found', `Memory record not found ${id}`, 1);
  return success(runtime, `agent.memory.${state}`, record, [`Agent memory marked ${state}`, `  id ${record.id}`].join('\n'));
}

async function handlePromote(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const [id, scopeRaw] = options.positionals;
  if (!id || !scopeRaw)
    return failure(runtime, 'invalid_memory_command', 'Usage: goodvibes-agent memory promote <id> <session|project|team> --yes', 2);
  if (!hasFlag(options, 'yes'))
    return failure(runtime, 'confirmation_required', `Refusing to promote memory record ${id} without --yes.`, 2);
  const record = await store.access.update(id, { scope: requireScope(scopeRaw) });
  if (!record) return failure(runtime, 'memory_not_found', `Memory record not found ${id}`, 1);
  return success(
    runtime,
    'agent.memory.promote',
    record,
    ['Agent memory promoted', `  id ${record.id}`, `  scope ${record.scope}`].join('\n'),
  );
}

/** `edit <id>`: corrects a record in place; each option given replaces that field, the rest (class, provenance, links) stay. */
async function handleEdit(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const id = options.positionals[0];
  const usageLine = 'Usage: goodvibes-agent memory edit <id> [--summary <text>] [--detail <text>] [--tags a,b] [--scope <scope>] --yes';
  if (!id || options.positionals.length > 1) return failure(runtime, 'invalid_memory_command', usageLine, 2);
  const summary = optionValue(options, 'summary');
  const detail = optionValue(options, 'detail');
  const tags = csvOption(options, 'tags');
  const scope = optionalScope(optionValue(options, 'scope'));
  if (summary === undefined && detail === undefined && tags === undefined && scope === undefined) {
    return failure(runtime, 'invalid_memory_command', `${usageLine}\nGive at least one field to change; memory show <id> shows the record first.`, 2);
  }
  if (!hasFlag(options, 'yes'))
    return failure(runtime, 'confirmation_required', `Refusing to edit memory record ${id} without --yes.`, 2);
  assertNoSecretLikeMemoryText([summary ?? '', detail ?? '', ...(tags ?? [])]);
  const record = await store.access.update(id, {
    ...(summary !== undefined ? { summary } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(tags !== undefined ? { tags: [...tags] } : {}),
    ...(scope !== undefined ? { scope } : {}),
  });
  if (!record) return failure(runtime, 'memory_not_found', `Memory record not found ${id}`, 1);
  return success(
    runtime,
    'agent.memory.edit',
    record,
    ['Agent memory edited', `  id ${record.id}`, `  summary ${record.summary}`, ...(record.tags.length ? [`  tags ${record.tags.join(', ')}`] : []), `  scope ${record.scope}`].join('\n'),
  );
}

async function handleLink(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const [fromId, toId, relation] = options.positionals;
  if (!fromId || !toId || !relation)
    return failure(runtime, 'invalid_memory_command', 'Usage: goodvibes-agent memory link <fromId> <toId> <relation> --yes', 2);
  if (!hasFlag(options, 'yes'))
    return failure(runtime, 'confirmation_required', `Refusing to link memory records ${fromId} and ${toId} without --yes.`, 2);
  const link = await store.access.link(fromId, toId, relation);
  if (!link) return failure(runtime, 'memory_link_failed', 'Memory link failed; check that both records exist.', 1);
  return success(
    runtime,
    'agent.memory.link',
    link,
    ['Agent memory linked', `  from ${fromId}`, `  to ${toId}`, `  relation ${relation}`].join('\n'),
  );
}

async function handleDelete(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const id = options.positionals[0];
  if (!id) return failure(runtime, 'invalid_memory_command', 'Usage: goodvibes-agent memory delete <id> --yes', 2);
  if (!hasFlag(options, 'yes'))
    return failure(runtime, 'confirmation_required', `Refusing to delete memory record ${id} without --yes.`, 2);
  if (!(await store.access.delete(id))) return failure(runtime, 'memory_not_found', `Memory record not found ${id}`, 1);
  return success(runtime, 'agent.memory.delete', { id }, [`Agent memory deleted: ${id}`, `  id ${id}`].join('\n'));
}

async function handleExport(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const pathArg = options.positionals[0];
  if (!pathArg)
    return failure(
      runtime,
      'invalid_memory_command',
      'Usage: goodvibes-agent memory export <path> [--scope <scope>] [--cls <class>] --yes',
      2,
    );
  if (!hasFlag(options, 'yes'))
    return failure(runtime, 'confirmation_required', `Refusing to export Agent memory bundle to ${pathArg} without --yes.`, 2);
  const filter = exportFilterFromOptions(options);
  const path = resolvePath(runtime, pathArg);
  const bundle = await store.access.exportBundle(filter);
  writeBundle(path, bundle);
  return success(
    runtime,
    'agent.memory.export',
    { path, bundle },
    ['Agent memory exported', `  records ${bundle.recordCount}`, `  links ${bundle.linkCount}`, `  path ${path}`].join('\n'),
  );
}

async function handleImport(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const pathArg = options.positionals[0];
  if (!pathArg) return failure(runtime, 'invalid_memory_command', 'Usage: goodvibes-agent memory import <path> --yes', 2);
  if (!hasFlag(options, 'yes'))
    return failure(runtime, 'confirmation_required', `Refusing to import Agent memory bundle from ${pathArg} without --yes.`, 2);
  const path = resolvePath(runtime, pathArg);
  const bundle = readBundle(path);
  const result = await store.access.importBundle(bundle);
  return success(
    runtime,
    'agent.memory.import',
    { path, result },
    [
      `Agent memory imported: ${result.importedRecords} record${result.importedRecords === 1 ? '' : 's'}`,
      `  records: ${result.importedRecords}`,
      `  links: ${result.importedLinks}`,
      `  skipped: ${result.skippedRecords}`,
    ].join('\n'),
  );
}

async function handleInspect(runtime: CliCommandRuntime, args: readonly string[]): Promise<CliCommandOutput> {
  const options = parseOptions(args);
  const pathArg = options.positionals[0];
  if (!pathArg) return failure(runtime, 'invalid_memory_command', 'Usage: goodvibes-agent memory handoff-inspect <path>', 2);
  const path = resolvePath(runtime, pathArg);
  const bundle = readBundle(path);
  return success(runtime, 'agent.memory.handoffInspect', { path, bundle }, renderBundleInspection(path, bundle));
}

async function handleVector(runtime: CliCommandRuntime, store: MemoryCommandStore, args: readonly string[]): Promise<CliCommandOutput> {
  const { sub: vectorSub, hasLiteralAfterMissingSub } = extractMemorySubcommand(args);
  if (hasLiteralAfterMissingSub) {
    return failure(runtime, 'invalid_memory_command', 'Usage: goodvibes-agent memory vector [status|doctor|rebuild]', 2);
  }
  const sub = (vectorSub ?? 'status').toLowerCase();
  if (sub === 'status') {
    const stats = await store.access.vectorStats();
    return success(
      runtime,
      'agent.memory.vector.status',
      stats,
      [
        'Agent memory vector index',
        `  backend: ${stats.backend}`,
        `  enabled: ${stats.enabled ? 'yes' : 'no'}`,
        `  available: ${stats.available ? 'yes' : 'no'}`,
        `  dimensions: ${stats.dimensions}`,
        `  indexed records: ${stats.indexedRecords}`,
        ...(stats.path ? [`  path: ${stats.path}`] : []),
        ...(stats.error ? [`  error: ${stats.error}`] : []),
      ].join('\n'),
    );
  }
  if (sub === 'doctor') {
    const report = await store.access.doctor();
    return success(
      runtime,
      'agent.memory.vector.doctor',
      report,
      [
        'Agent memory vector doctor',
        `  vector backend: ${report.vector.backend}`,
        `  vector available: ${report.vector.available ? 'yes' : 'no'}`,
        `  indexed records: ${report.vector.indexedRecords}`,
        `  active embedding provider: ${report.embeddings.activeProviderId || '(none)'}`,
        `  embedding providers: ${report.embeddings.providers.length}`,
        ...report.embeddings.warnings.map((warning) => `  warning: ${warning}`),
      ].join('\n'),
    );
  }
  if (sub === 'rebuild') {
    if (!store.local) {
      return failure(runtime, 'memory_rebuild_host_owned', [
        'The connected host owns the memory index and keeps it current on every write; this command does not rebuild an index it does not hold.',
        'A forced rebuild is the host\'s own admin action (POST /api/memory/vector/rebuild on the host).',
      ].join(' '), 1);
    }
    const stats = await store.local.rebuildVectorsAsync();
    return success(
      runtime,
      'agent.memory.vector.rebuild',
      stats,
      [
        'Agent memory vector rebuild complete',
        `  backend: ${stats.backend}`,
        `  indexed records: ${stats.indexedRecords}`,
        ...(stats.error ? [`  error: ${stats.error}`] : []),
      ].join('\n'),
    );
  }
  return failure(runtime, 'invalid_memory_command', 'Usage: goodvibes-agent memory vector [status|doctor|rebuild]', 2);
}

export async function handleMemoryCommand(runtime: CliCommandRuntime): Promise<CliCommandOutput> {
  try {
    const { sub, rest, hasLiteralAfterMissingSub } = extractMemorySubcommand(commandArgsWithLiteralMarker(runtime.cli));
    if (hasLiteralAfterMissingSub) {
      return failure(runtime, 'invalid_memory_command', usage(), 2);
    }
    const normalized = (sub ?? 'list').toLowerCase();
    if (normalized === 'handoff-inspect' || normalized === 'inspect') return await handleInspect(runtime, rest);
    return await withMemoryCommandStore(runtime, isWritingSubcommand(normalized, rest), async (store) => {
      if (normalized === 'list' || normalized === 'ls') return handleList(runtime, store, rest);
      if (normalized === 'search' || normalized === 'find') return handleSearch(runtime, store, rest);
      if (normalized === 'add' || normalized === 'create') return handleAdd(runtime, store, rest);
      if (normalized === 'show' || normalized === 'get') return handleShow(runtime, store, rest);
      if (normalized === 'queue') return handleQueue(runtime, store, rest);
      if (normalized === 'review') return handleReview(runtime, store, rest);
      if (normalized === 'stale') return handleReviewShortcut(runtime, store, 'stale', rest);
      if (normalized === 'contradict' || normalized === 'contradicted') return handleReviewShortcut(runtime, store, 'contradicted', rest);
      if (normalized === 'promote') return handlePromote(runtime, store, rest);
      if (normalized === 'edit') return handleEdit(runtime, store, rest);
      if (normalized === 'link') return handleLink(runtime, store, rest);
      if (normalized === 'delete' || normalized === 'remove' || normalized === 'rm') return handleDelete(runtime, store, rest);
      if (normalized === 'export' || normalized === 'handoff-export' || normalized === 'share') return handleExport(runtime, store, rest);
      if (normalized === 'import' || normalized === 'handoff-import') return handleImport(runtime, store, rest);
      if (normalized === 'vector' || normalized === 'vectors') return handleVector(runtime, store, rest);
      return failure(runtime, 'invalid_memory_command', usage(), 2);
    });
  } catch (error) {
    return errorOutput(runtime, error);
  }
}
