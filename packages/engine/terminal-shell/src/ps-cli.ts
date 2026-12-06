/**
 * ps-cli.ts — pure Unix-style process inspection, stop, cleanup, and wait CLI
 * for daemon-managed jobs (`goodvibes-daemon ps`, `goodvibes ps`,
 * `goodvibes-agent ps`).
 *
 * Intentionally pure: no `steer` or conversational actions live here. Only
 * listing (`ps` / `ps list`), inspecting (`ps inspect`), stopping (`ps stop`),
 * cleaning orphaned/hung jobs (`ps clean`), and waiting for completion
 * (`ps wait`).
 */
import { basename, resolve } from 'node:path';
import type { FleetDaemonInfo, ProcessNode, ProcessOrigin } from '@goodvibes/engine/platform/platform/runtime/fleet';
import { getDisplayWidth, padDisplayEnd, truncateDisplay } from '@goodvibes/engine/platform/platform/utils/terminal-width';
import type { CommandOptionSpec } from './cli-catalog-types.js';
import { formatElapsed, formatUsd } from './format.js';
import { sanitizeTerminalPlainText } from './renderer/inline-renderer.js';

export const PS_SUBCOMMANDS = ['list', 'inspect', 'stop', 'clean', 'wait'] as const;
export type PsSubcommand = (typeof PS_SUBCOMMANDS)[number];

/**
 * Options declared on `ps` across all three CLI catalogs (`goodvibes-daemon`,
 * `goodvibes`, `goodvibes-agent`), so option validation stays identical and
 * never drifts across binaries.
 */
export const PS_COMMAND_OPTIONS: readonly CommandOptionSpec[] = [
  { tokens: ['--all', '-a'], takesValue: false },
  { tokens: ['--flat'], takesValue: false },
  { tokens: ['--wide', '-w'], takesValue: false },
  { tokens: ['--quiet', '-q'], takesValue: false },
  { tokens: ['--orphaned'], takesValue: false },
  { tokens: ['--hung', '--stalled'], takesValue: false },
  { tokens: ['--project'], takesValue: true },
  { tokens: ['--kind'], takesValue: true },
  { tokens: ['--machine'], takesValue: true },
  { tokens: ['--sort'], takesValue: true },
  // Optional seconds value (`--watch`, `--watch 5`, `--watch=5`): declared as
  // no-value so bare `--watch` never errors; the handler consumes a numeric
  // next word when present.
  { tokens: ['--watch'], takesValue: false },
  { tokens: ['--dry-run'], takesValue: false },
  { tokens: ['--stalled-for'], takesValue: true },
  { tokens: ['--include-detached'], takesValue: false },
  { tokens: ['--no-cascade'], takesValue: false },
  { tokens: ['--timeout'], takesValue: true },
];

export interface PsSnapshotResponse {
  readonly capturedAt: number;
  readonly nodes: readonly ProcessNode[];
  readonly truncated?: boolean | undefined;
  readonly totalCount?: number | undefined;
  readonly daemon?: FleetDaemonInfo | undefined;
}

export interface PsArchivedListResponse {
  readonly nodes: readonly ProcessNode[];
}

export interface PsStopResponse {
  readonly affected?: readonly string[] | undefined;
}

export interface PsCleanMatchedItem {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly label: string;
  readonly reason: 'orphaned' | 'hung';
  readonly detail: string;
  readonly projectRoot?: string | undefined;
  readonly origin?: ProcessOrigin | undefined;
  readonly stopped: boolean;
}

export interface PsCleanResponse {
  readonly dryRun: boolean;
  readonly daemonHost: string;
  readonly inspected: number;
  readonly matched: readonly PsCleanMatchedItem[];
  readonly stopped: number;
  readonly affected: readonly string[];
  readonly skipped: number;
}

export type PsDaemonInvoke = <T = unknown>(
  methodId: string,
  input: Record<string, unknown>,
  options: { readonly readOnly?: boolean; readonly explicitUserRequest?: boolean },
) => Promise<
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly error: string; readonly fix?: string | undefined }
>;

export interface PsCliInput {
  readonly program: string;
  readonly args: readonly string[];
  readonly json: boolean;
  readonly targetUrl?: string | undefined;
  readonly invoke: PsDaemonInvoke;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly isTty?: boolean | undefined;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly maxWatchIterations?: number | undefined;
  readonly cwd?: string | undefined;
}

export type ResolveJobIdResult =
  | { readonly ok: true; readonly node: ProcessNode }
  | { readonly ok: false; readonly reason: 'not-found' }
  | { readonly ok: false; readonly reason: 'ambiguous'; readonly matches: readonly ProcessNode[] };

const TERMINAL_STATES: ReadonlySet<string> = new Set([
  'done',
  'completed',
  'failed',
  'killed',
  'interrupted',
  'cancelled',
  'stopped',
]);

const SUCCESS_TERMINAL_STATES: ReadonlySet<string> = new Set(['done', 'completed']);

/** Standing or externally observed kinds that are never auto-cleaned as orphaned/hung. */
const NEVER_AUTO_CLEAN_KINDS: ReadonlySet<string> = new Set([
  'schedule',
  'trigger',
  'hook-action',
  'watcher',
  'observed-external',
  'code-index',
]);

/** Originating programs representing intentionally detached or daemon-owned work. */
const DETACHED_ORIGIN_PROGRAMS: ReadonlySet<string> = new Set([
  'schedule',
  'trigger',
  'channel',
  'daemon',
  'work-plan',
]);

const VALID_SORT_KEYS = ['elapsed', 'cost', 'state', 'id'] as const;
type PsSortKey = (typeof VALID_SORT_KEYS)[number];

/** True when a fleet node state represents finished/ended work. */
export function isTerminalProcessState(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

/** Pre-indexed process tree for O(1) ancestor and descendant safety checks. */
export interface PsProcessTreeIndex {
  readonly byId: ReadonlyMap<string, ProcessNode>;
  readonly childrenByParent: ReadonlyMap<string, readonly ProcessNode[]>;
}

type PsProcessTreeInput = readonly ProcessNode[] | ReadonlyMap<string, readonly ProcessNode[]> | PsProcessTreeIndex;

/** Build an index of nodes by id and children by parentId for tree-aware orphan/hung checks. */
export function buildProcessTreeIndex(nodes: readonly ProcessNode[]): PsProcessTreeIndex {
  const byId = new Map<string, ProcessNode>();
  const childrenByParent = new Map<string, ProcessNode[]>();
  for (const node of nodes) {
    byId.set(node.id, node);
  }
  for (const node of nodes) {
    if (!node.parentId || node.parentId === node.id) continue;
    let list = childrenByParent.get(node.parentId);
    if (!list) {
      list = [];
      childrenByParent.set(node.parentId, list);
    }
    list.push(node);
  }
  return { byId, childrenByParent };
}

function resolveProcessTreeIndex(input: PsProcessTreeInput | undefined): PsProcessTreeIndex | undefined {
  if (input === undefined) return undefined;
  if (Array.isArray(input)) return buildProcessTreeIndex(input);
  if (input instanceof Map) {
    const byId = new Map<string, ProcessNode>();
    for (const children of input.values()) {
      for (const child of children) byId.set(child.id, child);
    }
    return { byId, childrenByParent: input };
  }
  return input as PsProcessTreeIndex;
}

function isDetachedProtectedNode(
  node: ProcessNode,
  byId: ReadonlyMap<string, ProcessNode> | undefined,
): boolean {
  let cursor: ProcessNode | undefined = node;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    const origin = cursor.origin;
    if (origin?.detached === true) return true;
    if (origin?.program !== undefined && DETACHED_ORIGIN_PROGRAMS.has(origin.program)) return true;
    cursor = cursor.parentId && byId ? byId.get(cursor.parentId) : undefined;
  }
  return false;
}

function isProtectedAutoCleanNode(
  node: ProcessNode,
  byId: ReadonlyMap<string, ProcessNode> | undefined,
): boolean {
  return NEVER_AUTO_CLEAN_KINDS.has(node.kind)
    || node.state === 'awaiting-approval'
    || node.needsAttention !== undefined
    || isDetachedProtectedNode(node, byId);
}

function hasProtectedLiveDescendant(
  rootId: string,
  tree: PsProcessTreeIndex,
): boolean {
  const visited = new Set<string>([rootId]);
  const stack = [...(tree.childrenByParent.get(rootId) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    if (!isTerminalProcessState(current.state ?? '') && isProtectedAutoCleanNode(current, tree.byId)) {
      return true;
    }
    const children = tree.childrenByParent.get(current.id);
    if (children) {
      for (const child of children) {
        if (!visited.has(child.id)) stack.push(child);
      }
    }
  }
  return false;
}

/**
 * True when a live user job's originating same-host client process has exited
 * and the job is eligible for orphan cleanup (aligned 1:1 with `fleet.clean`).
 */
export function isOrphanedProcessNode(
  node: ProcessNode,
  daemonHost?: string,
  allNodes?: PsProcessTreeInput,
): boolean {
  const state = node.state ?? '';
  if (isTerminalProcessState(state)) return false;
  if (node.serves === 'system') return false;
  if (node.capabilities?.killable !== true) return false;
  const tree = resolveProcessTreeIndex(allNodes);
  if (isProtectedAutoCleanNode(node, tree?.byId)) return false;
  if (tree && hasProtectedLiveDescendant(node.id, tree)) return false;
  const origin = node.origin;
  if (!origin) return false;
  if (!daemonHost || origin.host !== daemonHost) return false;
  if (typeof origin.pid !== 'number' || !Number.isSafeInteger(origin.pid) || origin.pid <= 0) return false;
  return origin.alive === false;
}

function isDependencyBlockedContractNode(node: ProcessNode): boolean {
  if (node.kind !== 'contract-group' && node.kind !== 'contract-unit') return false;
  const raw = node.raw as {
    readonly status?: unknown;
    readonly group?: { readonly status?: unknown } | undefined;
    readonly unit?: { readonly status?: unknown } | undefined;
  } | undefined;
  if (raw?.status === 'blocked') return true;
  if (node.kind === 'contract-group' && raw?.group?.status === 'blocked') return true;
  if (node.kind === 'contract-unit' && raw?.unit?.status === 'blocked') return true;
  return false;
}

function isSingleNodeHungCandidate(node: ProcessNode): boolean {
  const state = node.state ?? '';
  if (isTerminalProcessState(state)) return false;
  if (isDependencyBlockedContractNode(node)) return false;
  return state === 'stalled' || node.stall !== undefined;
}

function hasProgressingLiveDescendant(
  rootId: string,
  childrenByParent: ReadonlyMap<string, readonly ProcessNode[]>,
): boolean {
  const visited = new Set<string>([rootId]);
  const stack = [...(childrenByParent.get(rootId) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    if (!isTerminalProcessState(current.state ?? '') && !isSingleNodeHungCandidate(current)) {
      return true;
    }
    const children = childrenByParent.get(current.id);
    if (children) {
      for (const child of children) {
        if (!visited.has(child.id)) stack.push(child);
      }
    }
  }
  return false;
}

/**
 * True when a live user job is stalled/quiet and eligible for hung cleanup
 * (aligned 1:1 with `fleet.clean`, excluding non-killable/standing/detached/attention/blocked
 * nodes, nodes with protected ancestors or descendants, and container nodes that still
 * have an actively progressing live descendant).
 */
export function isHungProcessNode(
  node: ProcessNode,
  allNodes?: PsProcessTreeInput,
): boolean {
  const state = node.state ?? '';
  if (isTerminalProcessState(state)) return false;
  if (node.serves === 'system') return false;
  if (node.capabilities?.killable !== true) return false;
  const tree = resolveProcessTreeIndex(allNodes);
  if (isProtectedAutoCleanNode(node, tree?.byId)) return false;
  if (tree && hasProtectedLiveDescendant(node.id, tree)) return false;
  if (!isSingleNodeHungCandidate(node)) return false;
  if (tree && hasProgressingLiveDescendant(node.id, tree.childrenByParent)) return false;
  return true;
}

function sanitizeLineText(text: string): string {
  return sanitizeTerminalPlainText(text).replace(/\s+/g, ' ').trim();
}

function sanitizeCellPreserveIndent(text: string): string {
  return sanitizeTerminalPlainText(text).replace(/[\r\n\t]+/g, ' ');
}

/**
 * Format a `ProcessOrigin` into a compact `program:pid@host` string with
 * `[dead]` (exited same-host client) or `[detached]` tags when applicable.
 */
export function formatProcessOrigin(origin: ProcessOrigin | undefined, _daemonHost?: string): string {
  if (!origin) return '-';
  const program = (origin.program ? sanitizeLineText(origin.program) : '')
    || (origin.device && sanitizeLineText(origin.device) ? `device:${sanitizeLineText(origin.device)}` : '')
    || (origin.principal ? sanitizeLineText(origin.principal) : '');
  const pidPart = typeof origin.pid === 'number' && Number.isSafeInteger(origin.pid) && origin.pid > 0
    ? String(origin.pid)
    : undefined;
  let base = '';
  if (program && pidPart) base = `${program}:${pidPart}`;
  else if (program) base = program;
  else if (pidPart) base = `pid:${pidPart}`;
  const host = origin.host ? sanitizeLineText(origin.host) : '';
  if (host) base = base ? `${base}@${host}` : host;
  if (!base) {
    if (origin.detached === true) return '[detached]';
    return '-';
  }
  if (origin.detached === true) return `${base} [detached]`;
  if (origin.alive === false) return `${base} [dead]`;
  return base;
}

/**
 * Resolve a job ID or unique short prefix against a list of `ProcessNode`s.
 * Exact match always wins; otherwise unique `startsWith` match (falling back
 * to a unique suffix-after-colon prefix match if no full-ID prefix matches).
 */
export function resolveJobIdPrefix(nodes: readonly ProcessNode[], query: string): ResolveJobIdResult {
  const trimmed = query.trim();
  if (!trimmed) return { ok: false, reason: 'not-found' };
  const exact = nodes.find((node) => node.id === trimmed);
  if (exact) return { ok: true, node: exact };
  const direct = nodes.filter((node) => node.id.startsWith(trimmed));
  if (direct.length === 1) return { ok: true, node: direct[0]! };
  if (direct.length > 1) return { ok: false, reason: 'ambiguous', matches: direct };
  const afterColon = nodes.filter((node) => {
    const colon = node.id.indexOf(':');
    return colon >= 0 && node.id.slice(colon + 1).startsWith(trimmed);
  });
  if (afterColon.length === 1) return { ok: true, node: afterColon[0]! };
  if (afterColon.length > 1) return { ok: false, reason: 'ambiguous', matches: afterColon };
  return { ok: false, reason: 'not-found' };
}

/** Maximum signed 32-bit delay accepted by `setTimeout` without overflowing to 1ms. */
const MAX_DURATION_MS = 2_147_483_647;

/** Parse a human duration (`500ms`, `30s`, `5m`, `1h`, or bare seconds `90`) to milliseconds. */
export function parseDurationMs(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(trimmed);
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const unit = match[2] ?? 's';
  const multiplier = unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000;
  const ms = Math.round(amount * multiplier);
  return Number.isSafeInteger(ms) && ms > 0 && ms <= MAX_DURATION_MS ? ms : undefined;
}

function normalizeProjectPath(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (/^\/+$/.test(trimmed)) return '/';
  return trimmed.replace(/\/+$/, '');
}

function isPathLikeProjectFilter(filter: string): boolean {
  const trimmed = filter.trim();
  return trimmed.startsWith('/') || trimmed.startsWith('.') || trimmed.includes('/') || trimmed.includes('\\');
}

function projectRootOf(node: ProcessNode): string | undefined {
  if (typeof node.projectRoot === 'string' && node.projectRoot.trim().length > 0) {
    return normalizeProjectPath(node.projectRoot);
  }
  if (typeof node.origin?.projectRoot === 'string' && node.origin.projectRoot.trim().length > 0) {
    return normalizeProjectPath(node.origin.projectRoot);
  }
  return undefined;
}

function projectNameOf(projectRoot: string | undefined): string {
  if (!projectRoot) return '-';
  const cleaned = normalizeProjectPath(projectRoot);
  if (!cleaned) return projectRoot;
  if (cleaned === '/') return '/';
  return basename(cleaned) || cleaned;
}

function matchesProject(node: ProcessNode, filter: string, cwd?: string): boolean {
  const trimmedFilter = filter.trim();
  if (!trimmedFilter) return true;
  const normNode = projectRootOf(node);
  if (!normNode) return false;

  if (isPathLikeProjectFilter(trimmedFilter)) {
    const normFilter = normalizeProjectPath(resolve(cwd ?? process.cwd(), trimmedFilter));
    if (normNode === normFilter) return true;
    return normFilter === '/' ? normNode.startsWith('/') : normNode.startsWith(`${normFilter}/`);
  }

  return basename(normNode) === trimmedFilter;
}

function matchesMachine(node: ProcessNode, filter: string, daemonHost?: string): boolean {
  const wanted = filter.trim().toLowerCase();
  if (!wanted) return true;
  const originHost = node.origin?.host?.trim();
  const effectiveHost = originHost && originHost.length > 0 ? originHost : daemonHost?.trim();
  if (!effectiveHost) return false;
  return effectiveHost.toLowerCase() === wanted;
}

function matchesKinds(node: ProcessNode, kinds: readonly string[]): boolean {
  if (kinds.length === 0) return true;
  const nodeKind = node.kind.toLowerCase();
  return kinds.some((entry) => entry.toLowerCase() === nodeKind);
}

function collapseLine(text: string | undefined, maxWidth = 64): string {
  if (!text) return '-';
  const oneLine = sanitizeLineText(text);
  if (!oneLine) return '-';
  if (getDisplayWidth(oneLine) <= maxWidth) return oneLine;
  return truncateDisplay(oneLine, Math.max(1, maxWidth));
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const safeHeaders = headers.map((header) => sanitizeLineText(header));
  const safeRows = rows.map((row) => row.map((cell) => sanitizeCellPreserveIndent(cell)));
  const widths = safeHeaders.map((header, column) => {
    let best = getDisplayWidth(header);
    for (const row of safeRows) {
      const cell = row[column] ?? '';
      const w = getDisplayWidth(cell);
      if (w > best) best = w;
    }
    return best;
  });
  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => (index === cells.length - 1 ? cell : padDisplayEnd(cell, widths[index]!)))
      .join('  ')
      .trimEnd();
  return [formatRow(safeHeaders), ...safeRows.map(formatRow)];
}

function stateOrderRank(state: string): number {
  if (state === 'awaiting-approval') return 0;
  if (state === 'stalled') return 1;
  if (!isTerminalProcessState(state)) return 2;
  if (state === 'failed') return 3;
  if (state === 'killed' || state === 'interrupted' || state === 'cancelled' || state === 'stopped') return 4;
  return 5;
}

function compareNodes(a: ProcessNode, b: ProcessNode, sortBy: PsSortKey | undefined): number {
  if (sortBy === 'elapsed') return b.elapsedMs - a.elapsedMs || a.id.localeCompare(b.id);
  if (sortBy === 'cost') {
    const costA = typeof a.costUsd === 'number' && a.costState !== 'unpriced' ? a.costUsd : -1;
    const costB = typeof b.costUsd === 'number' && b.costState !== 'unpriced' ? b.costUsd : -1;
    return costB - costA || a.id.localeCompare(b.id);
  }
  if (sortBy === 'state') {
    return stateOrderRank(a.state) - stateOrderRank(b.state) || a.state.localeCompare(b.state) || a.id.localeCompare(b.id);
  }
  if (sortBy === 'id') return a.id.localeCompare(b.id);
  // Default: live-first, then newest/original order stability by startedAt desc / id.
  const liveA = isTerminalProcessState(a.state) ? 1 : 0;
  const liveB = isTerminalProcessState(b.state) ? 1 : 0;
  if (liveA !== liveB) return liveA - liveB;
  return (b.startedAt ?? 0) - (a.startedAt ?? 0) || a.id.localeCompare(b.id);
}

interface TreeDisplayRow {
  readonly node: ProcessNode;
  readonly idPrefix: string;
}

function buildTreeRows(nodes: readonly ProcessNode[], sortBy: PsSortKey | undefined): TreeDisplayRow[] {
  const byId = new Map<string, ProcessNode>(nodes.map((node) => [node.id, node]));
  const children = new Map<string, ProcessNode[]>();
  const roots: ProcessNode[] = [];
  for (const node of nodes) {
    if (node.parentId && node.parentId !== node.id && byId.has(node.parentId)) {
      const list = children.get(node.parentId) ?? [];
      list.push(node);
      children.set(node.parentId, list);
    } else {
      roots.push(node);
    }
  }
  const sortList = (list: ProcessNode[]): ProcessNode[] => [...list].sort((a, b) => compareNodes(a, b, sortBy));
  const out: TreeDisplayRow[] = [];
  const visited = new Set<string>();
  const walk = (node: ProcessNode, ancestorPrefix: string, isRoot: boolean, isLast: boolean): void => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const idPrefix = isRoot ? '' : `${ancestorPrefix}${isLast ? '└─ ' : '├─ '}`;
    out.push({ node, idPrefix });
    const kids = sortList(children.get(node.id) ?? []);
    const nextPrefix = isRoot ? '' : `${ancestorPrefix}${isLast ? '   ' : '│  '}`;
    kids.forEach((child, index) => {
      walk(child, nextPrefix, false, index === kids.length - 1);
    });
  };
  const sortedRoots = sortList(roots);
  sortedRoots.forEach((root, index) => {
    walk(root, '', true, index === sortedRoots.length - 1);
  });
  for (const node of nodes) {
    if (!visited.has(node.id)) out.push({ node, idPrefix: '' });
  }
  return out;
}

function formatDaemonHeader(daemon: FleetDaemonInfo | undefined, targetUrl: string | undefined): string | undefined {
  const safeTarget = targetUrl ? sanitizeLineText(targetUrl) : undefined;
  if (daemon) {
    const safeHost = sanitizeLineText(daemon.host);
    const safeVersion = sanitizeLineText(daemon.version);
    const parts = [`pid ${daemon.pid}`, `v${safeVersion}`, ...(safeTarget ? [safeTarget] : [])];
    return `DAEMON  ${safeHost} (${parts.join(' · ')})`;
  }
  return safeTarget ? `DAEMON  ${safeTarget}` : undefined;
}

function formatNodeCost(node: ProcessNode): string {
  if (typeof node.costUsd === 'number' && node.costState !== 'unpriced') {
    return formatUsd(node.costUsd, { estimated: node.costState === 'estimated' });
  }
  return '-';
}

function formatNodeActivity(node: ProcessNode): string {
  const raw = node.currentActivity?.text || node.headline?.text || node.label;
  return collapseLine(raw, 60);
}

function usageError(input: PsCliInput, message: string, usageLine: string): number {
  if (input.json) {
    input.stdout(JSON.stringify({ ok: false, code: 'PARSE_ERROR', error: message, fix: `Usage: ${usageLine}` }, null, 2));
  } else {
    input.stderr(`${input.program} ps: ${message}`);
    input.stderr(`Usage: ${usageLine}`);
  }
  return 2;
}

function daemonError(
  input: PsCliInput,
  outcome: { readonly code: string; readonly error: string; readonly fix?: string | undefined },
  ndjson = false,
): number {
  if (input.json) {
    const payload = { ok: false, code: outcome.code, error: outcome.error, ...(outcome.fix ? { fix: outcome.fix } : {}) };
    input.stdout(ndjson ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
  } else {
    const errText = sanitizeTerminalPlainText(outcome.error);
    const fixText = outcome.fix ? sanitizeTerminalPlainText(outcome.fix) : undefined;
    input.stderr(`${input.program} ps: ${errText}${fixText ? `\n  ${fixText}` : ''}`);
  }
  return 1;
}

function reportLookupError(input: PsCliInput, query: string, lookup: Exclude<ResolveJobIdResult, { readonly ok: true }>): number {
  if (lookup.reason === 'ambiguous') {
    const candidates = lookup.matches.map((node) => node.id);
    const error = `job id prefix '${query}' is ambiguous (${candidates.length} matches: ${candidates.join(', ')})`;
    if (input.json) {
      input.stdout(JSON.stringify({ ok: false, code: 'AMBIGUOUS_JOB_ID', error, candidates }, null, 2));
    } else {
      input.stderr(`${input.program} ps: ${error}`);
      input.stderr('  Pass a longer prefix or the full job id.');
    }
    return 1;
  }
  const error = `no job found matching '${query}'`;
  if (input.json) {
    input.stdout(JSON.stringify({ ok: false, code: 'JOB_NOT_FOUND', error }, null, 2));
  } else {
    input.stderr(`${input.program} ps: ${error}`);
    input.stderr(`  Run \`${input.program} ps --all\` to include completed and archived jobs.`);
  }
  return 1;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const clamped = Number.isFinite(ms) ? Math.min(Math.max(0, Math.round(ms)), MAX_DURATION_MS) : 0;
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, clamped);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function splitOpt(token: string): { readonly name: string; readonly inline: string | undefined } {
  const eq = token.indexOf('=');
  if (eq < 0) return { name: token, inline: undefined };
  return { name: token.slice(0, eq), inline: token.slice(eq + 1) };
}

function takeValue(
  args: readonly string[],
  index: number,
  name: string,
  inline: string | undefined,
): { readonly ok: true; readonly value: string; readonly nextIndex: number } | { readonly ok: false; readonly error: string } {
  if (inline !== undefined) {
    if (!inline.trim()) return { ok: false, error: `${name} requires a non-empty value.` };
    return { ok: true, value: inline, nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined || (next.startsWith('-') && next !== '-')) {
    return { ok: false, error: `${name} requires a value.` };
  }
  return { ok: true, value: next, nextIndex: index + 1 };
}

function mergeSnapshotAndArchived(
  snapshotNodes: readonly ProcessNode[],
  archivedNodes: readonly ProcessNode[],
): ProcessNode[] {
  const seen = new Set<string>();
  const merged: ProcessNode[] = [];
  for (const node of snapshotNodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    merged.push(node);
  }
  for (const node of archivedNodes) {
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    merged.push(node);
  }
  return merged;
}

async function fetchSnapshotAndOptionalArchive(
  input: PsCliInput,
  includeArchived: boolean,
  ndjson = false,
): Promise<
  | { readonly ok: true; readonly snapshot: PsSnapshotResponse; readonly nodes: readonly ProcessNode[] }
  | { readonly ok: false; readonly exitCode: number }
> {
  const snapOutcome = await input.invoke<PsSnapshotResponse>('fleet.snapshot', {}, { readOnly: true });
  if (!snapOutcome.ok) return { ok: false, exitCode: daemonError(input, snapOutcome, ndjson) };
  const snapshot = snapOutcome.data;
  const liveNodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  if (!includeArchived) {
    return { ok: true, snapshot, nodes: liveNodes };
  }
  const archivedOutcome = await input.invoke<PsArchivedListResponse>('fleet.archived.list', {}, { readOnly: true });
  const archivedNodes = archivedOutcome.ok && Array.isArray(archivedOutcome.data?.nodes)
    ? archivedOutcome.data.nodes
    : [];
  return { ok: true, snapshot, nodes: mergeSnapshotAndArchived(liveNodes, archivedNodes) };
}

async function runPsList(input: PsCliInput, args: readonly string[]): Promise<number> {
  const usageLine = `${input.program} ps [list] [--all|-a] [--flat] [--wide|-w] [-q|--quiet] [--orphaned] [--hung|--stalled] [--project <dir>] [--kind <kind>] [--machine <host>] [--sort elapsed|cost|state|id] [--watch [seconds]] [--json]`;
  let all = false;
  let flat = false;
  let wide = false;
  let quiet = false;
  let orphanedOnly = false;
  let hungOnly = false;
  let projectFilter: string | undefined;
  const kindFilters: string[] = [];
  let machineFilter: string | undefined;
  let sortBy: PsSortKey | undefined;
  let watchIntervalMs: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') {
      const extra = args[i + 1];
      if (extra !== undefined) return usageError(input, `unexpected argument '${extra}'.`, usageLine);
      break;
    }
    if (!token.startsWith('-')) {
      return usageError(input, `unexpected argument '${token}'.`, usageLine);
    }
    const { name, inline } = splitOpt(token);
    switch (name) {
      case '--all':
      case '-a':
        if (inline !== undefined) return usageError(input, `${name} takes no value.`, usageLine);
        all = true;
        break;
      case '--flat':
        if (inline !== undefined) return usageError(input, `${name} takes no value.`, usageLine);
        flat = true;
        break;
      case '--wide':
      case '-w':
        if (inline !== undefined) return usageError(input, `${name} takes no value.`, usageLine);
        wide = true;
        break;
      case '--quiet':
      case '-q':
        if (inline !== undefined) return usageError(input, `${name} takes no value.`, usageLine);
        quiet = true;
        break;
      case '--orphaned':
        if (inline !== undefined) return usageError(input, `${name} takes no value.`, usageLine);
        orphanedOnly = true;
        break;
      case '--hung':
      case '--stalled':
        if (inline !== undefined) return usageError(input, `${name} takes no value.`, usageLine);
        hungOnly = true;
        break;
      case '--project': {
        const res = takeValue(args, i, name, inline);
        if (!res.ok) return usageError(input, res.error, usageLine);
        projectFilter = res.value;
        i = res.nextIndex;
        break;
      }
      case '--kind': {
        const res = takeValue(args, i, name, inline);
        if (!res.ok) return usageError(input, res.error, usageLine);
        for (const piece of res.value.split(',')) {
          const k = piece.trim();
          if (k) kindFilters.push(k);
        }
        i = res.nextIndex;
        break;
      }
      case '--machine': {
        const res = takeValue(args, i, name, inline);
        if (!res.ok) return usageError(input, res.error, usageLine);
        machineFilter = res.value;
        i = res.nextIndex;
        break;
      }
      case '--sort': {
        const res = takeValue(args, i, name, inline);
        if (!res.ok) return usageError(input, res.error, usageLine);
        const key = res.value.trim().toLowerCase();
        if (!(VALID_SORT_KEYS as readonly string[]).includes(key)) {
          return usageError(input, `--sort must be one of: ${VALID_SORT_KEYS.join(', ')}.`, usageLine);
        }
        sortBy = key as PsSortKey;
        i = res.nextIndex;
        break;
      }
      case '--watch': {
        let rawInterval: string | undefined = inline;
        if (rawInterval === undefined) {
          const next = args[i + 1];
          if (next !== undefined && /^\d+(?:\.\d+)?(?:ms|s|m|h)?$/i.test(next)) {
            rawInterval = next;
            i += 1;
          }
        }
        if (rawInterval !== undefined) {
          const parsed = parseDurationMs(rawInterval);
          if (parsed === undefined) return usageError(input, `--watch interval '${rawInterval}' must be a positive duration up to ${MAX_DURATION_MS}ms (e.g. 2, 5s).`, usageLine);
          watchIntervalMs = parsed;
        } else {
          watchIntervalMs = 2_000;
        }
        break;
      }
      default:
        return usageError(input, `unknown option '${name}'.`, usageLine);
    }
  }

  const hasFilters = orphanedOnly || hungOnly || projectFilter !== undefined || kindFilters.length > 0 || machineFilter !== undefined;

  const renderOnce = async (ndjson: boolean, clearPrefix = ''): Promise<number> => {
    const fetched = await fetchSnapshotAndOptionalArchive(input, all, ndjson);
    if (!fetched.ok) return fetched.exitCode;
    const { snapshot, nodes } = fetched;
    const daemonHost = snapshot.daemon?.host;

    const treeIndex = (orphanedOnly || hungOnly) ? buildProcessTreeIndex(nodes) : undefined;
    const filtered = nodes.filter((node) => {
      if (!all) {
        if (isTerminalProcessState(node.state)) return false;
        if (node.serves === 'system') return false;
      }
      if (orphanedOnly && hungOnly) {
        if (!isOrphanedProcessNode(node, daemonHost, treeIndex) && !isHungProcessNode(node, treeIndex)) return false;
      } else if (orphanedOnly) {
        if (!isOrphanedProcessNode(node, daemonHost, treeIndex)) return false;
      } else if (hungOnly) {
        if (!isHungProcessNode(node, treeIndex)) return false;
      }
      if (projectFilter !== undefined && !matchesProject(node, projectFilter, input.cwd)) return false;
      if (!matchesKinds(node, kindFilters)) return false;
      if (machineFilter !== undefined && !matchesMachine(node, machineFilter, daemonHost)) return false;
      return true;
    });

    const displayRows: readonly TreeDisplayRow[] = flat
      ? [...filtered].sort((a, b) => compareNodes(a, b, sortBy)).map((node) => ({ node, idPrefix: '' }))
      : buildTreeRows(filtered, sortBy);

    if (input.json) {
      const payload = {
        ok: true,
        daemon: snapshot.daemon ?? null,
        target: input.targetUrl ?? null,
        capturedAt: snapshot.capturedAt,
        totalCount: snapshot.totalCount ?? nodes.length,
        jobs: displayRows.map((row) => row.node),
      };
      input.stdout(ndjson ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
      return 0;
    }

    if (quiet) {
      if (displayRows.length > 0) {
        input.stdout(`${clearPrefix}${displayRows.map((row) => sanitizeLineText(row.node.id)).join('\n')}`);
      } else if (clearPrefix) {
        input.stdout(clearPrefix);
      }
      return 0;
    }

    const lines: string[] = [];
    const header = formatDaemonHeader(snapshot.daemon, input.targetUrl);
    if (header) lines.push(header);

    if (displayRows.length === 0) {
      lines.push(hasFilters ? 'No jobs matching filter.' : 'No active jobs.');
      input.stdout(`${clearPrefix}${lines.join('\n')}`);
      return 0;
    }

    const headers = wide
      ? ['ID', 'KIND', 'STATE', 'PROJECT', 'ORIGIN', 'ELAPSED', 'MODEL', 'COST', 'ACTIVITY']
      : ['ID', 'KIND', 'STATE', 'PROJECT', 'ORIGIN', 'ELAPSED', 'ACTIVITY'];

    const tableRows = displayRows.map(({ node, idPrefix }) => {
      const safeId = `${idPrefix}${sanitizeLineText(node.id)}`;
      const safeKind = sanitizeLineText(node.kind);
      const safeState = sanitizeLineText(node.state);
      const project = sanitizeLineText(projectNameOf(node.projectRoot ?? node.origin?.projectRoot)) || '-';
      const origin = formatProcessOrigin(node.origin, daemonHost);
      const elapsed = formatElapsed(Math.max(0, node.elapsedMs));
      const activity = formatNodeActivity(node);
      if (wide) {
        return [
          safeId,
          safeKind,
          safeState,
          project,
          origin,
          elapsed,
          node.model ? sanitizeLineText(node.model) || '-' : '-',
          formatNodeCost(node),
          activity,
        ];
      }
      return [
        safeId,
        safeKind,
        safeState,
        project,
        origin,
        elapsed,
        activity,
      ];
    });

    lines.push(...renderTable(headers, tableRows));
    input.stdout(`${clearPrefix}${lines.join('\n')}`);
    return 0;
  };

  if (watchIntervalMs === undefined) {
    return renderOnce(false);
  }

  const controller = new AbortController();
  const onExternalAbort = (): void => { controller.abort(); };
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const onSig = (): void => { controller.abort(); };
  const attachSignals = input.signal === undefined && typeof process !== 'undefined' && typeof process.on === 'function';
  if (attachSignals) {
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
  }

  const sleepFn = input.sleep ?? defaultSleep;
  const isTty = input.isTty ?? (typeof process !== 'undefined' && process.stdout?.isTTY === true);
  let iterations = 0;

  try {
    while (!controller.signal.aborted) {
      const clearPrefix = !input.json && isTty ? '\x1b[2J\x1b[H' : '';
      const code = await renderOnce(input.json, clearPrefix);
      if (code !== 0) return code;
      iterations += 1;
      if (input.maxWatchIterations !== undefined && iterations >= input.maxWatchIterations) break;
      await sleepFn(watchIntervalMs, controller.signal);
    }
    return controller.signal.aborted ? 130 : 0;
  } finally {
    if (input.signal) input.signal.removeEventListener('abort', onExternalAbort);
    if (attachSignals) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
  }
}

async function runPsInspect(input: PsCliInput, args: readonly string[]): Promise<number> {
  const usageLine = `${input.program} ps inspect <id-or-prefix> [--json]`;
  const positionals: string[] = [];
  let literalsOnly = false;
  for (const token of args) {
    if (!literalsOnly && token === '--') {
      literalsOnly = true;
      continue;
    }
    if (!literalsOnly && token.startsWith('-') && token !== '-') {
      return usageError(input, `unknown option '${token}'.`, usageLine);
    }
    positionals.push(token);
  }
  if (positionals.length !== 1) {
    return usageError(input, positionals.length === 0 ? 'inspect requires a job id or prefix.' : 'inspect takes only one job id or prefix.', usageLine);
  }
  const query = positionals[0]!;
  const snapOutcome = await input.invoke<PsSnapshotResponse>('fleet.snapshot', {}, { readOnly: true });
  if (!snapOutcome.ok) return daemonError(input, snapOutcome);
  const snapshot = snapOutcome.data;
  const liveNodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];

  let allNodes: readonly ProcessNode[] = liveNodes;
  let lookup = resolveJobIdPrefix(liveNodes, query);
  if (!lookup.ok && lookup.reason === 'not-found') {
    const archivedOutcome = await input.invoke<PsArchivedListResponse>('fleet.archived.list', {}, { readOnly: true });
    if (archivedOutcome.ok && Array.isArray(archivedOutcome.data?.nodes)) {
      allNodes = mergeSnapshotAndArchived(liveNodes, archivedOutcome.data.nodes);
      lookup = resolveJobIdPrefix(allNodes, query);
    }
  }
  if (!lookup.ok) return reportLookupError(input, query, lookup);

  const node = lookup.node;
  const children = allNodes.filter((candidate) => candidate.parentId === node.id);

  if (input.json) {
    input.stdout(JSON.stringify({
      ok: true,
      daemon: snapshot.daemon ?? null,
      target: input.targetUrl ?? null,
      job: node,
      children,
    }, null, 2));
    return 0;
  }

  const lines: string[] = [
    `Job:       ${sanitizeLineText(node.id)}`,
    `Kind:      ${sanitizeLineText(node.kind)}`,
    `State:     ${sanitizeLineText(node.state)}`,
    `Label:     ${sanitizeLineText(node.label)}`,
  ];
  if (node.task) lines.push(`Task:      ${collapseLine(node.task, 200)}`);
  const project = node.projectRoot ?? node.origin?.projectRoot;
  if (project) lines.push(`Project:   ${sanitizeLineText(project)}`);
  if (snapshot.daemon) {
    lines.push(`Daemon:    ${sanitizeLineText(snapshot.daemon.host)} (pid ${snapshot.daemon.pid} · v${sanitizeLineText(snapshot.daemon.version)})`);
  }
  if (node.origin) {
    lines.push(`Origin:    ${formatProcessOrigin(node.origin, snapshot.daemon?.host)}`);
    if (node.origin.program) lines.push(`  program:   ${sanitizeLineText(node.origin.program)}`);
    if (node.origin.pid !== undefined) lines.push(`  pid:       ${node.origin.pid}`);
    if (node.origin.host) lines.push(`  host:      ${sanitizeLineText(node.origin.host)}`);
    if (node.origin.alive !== undefined) lines.push(`  alive:     ${node.origin.alive ? 'yes' : 'no (exited)'}`);
    if (node.origin.detached !== undefined) lines.push(`  detached:  ${node.origin.detached ? 'yes' : 'no'}`);
    if (node.origin.device) lines.push(`  device:    ${sanitizeLineText(node.origin.device)}`);
    if (node.origin.principal) lines.push(`  principal: ${sanitizeLineText(node.origin.principal)}`);
    if (node.origin.sessionId) lines.push(`  session:   ${sanitizeLineText(node.origin.sessionId)}`);
    if (node.origin.processIdentity) lines.push(`  identity:  ${sanitizeLineText(node.origin.processIdentity)}`);
  }
  if (node.model) {
    lines.push(`Model:     ${node.provider ? `${sanitizeLineText(node.provider)}/` : ''}${sanitizeLineText(node.model)}`);
  }
  lines.push(`Elapsed:   ${formatElapsed(Math.max(0, node.elapsedMs))}`);
  if (node.usage) {
    const totalTokens = node.usage.inputTokens + node.usage.outputTokens + node.usage.cacheReadTokens + node.usage.cacheWriteTokens;
    lines.push(`Usage:     ${totalTokens.toLocaleString()} tokens (${node.usage.turnCount} turns, ${node.usage.toolCallCount} tools, ${node.usage.llmCallCount} calls)`);
  }
  const cost = formatNodeCost(node);
  if (cost !== '-') lines.push(`Cost:      ${cost}`);
  if (node.stall) {
    lines.push(`Stall:     quiet for ${formatElapsed(node.stall.quietForMs)} (since ${new Date(node.stall.since).toISOString()})`);
  }
  if (node.currentActivity) {
    const safeTool = node.currentActivity.toolName ? `${sanitizeLineText(node.currentActivity.toolName)}: ` : '';
    lines.push(`Activity:  ${safeTool}${collapseLine(node.currentActivity.text, 200)}`);
  }
  if (children.length > 0) {
    lines.push(`Children (${children.length}):`);
    for (const child of children) {
      lines.push(`  ${sanitizeLineText(child.id)}  ${sanitizeLineText(child.kind)}  ${sanitizeLineText(child.state)}  ${collapseLine(child.label, 80)}`);
    }
  }
  input.stdout(lines.join('\n'));
  return 0;
}

async function runPsStop(input: PsCliInput, args: readonly string[]): Promise<number> {
  const usageLine = `${input.program} ps stop <id-or-prefix...> [--no-cascade] [--json]`;
  let noCascade = false;
  const queries: string[] = [];

  let literalsOnly = false;
  for (const token of args) {
    if (!literalsOnly && token === '--') {
      literalsOnly = true;
      continue;
    }
    if (!literalsOnly && token.startsWith('-') && token !== '-') {
      const { name, inline } = splitOpt(token);
      if (name === '--no-cascade') {
        if (inline !== undefined) return usageError(input, '--no-cascade takes no value.', usageLine);
        noCascade = true;
      } else {
        return usageError(input, `unknown option '${name}'.`, usageLine);
      }
      continue;
    }
    queries.push(token);
  }
  if (queries.length === 0) {
    return usageError(input, 'stop requires at least one job id or prefix.', usageLine);
  }

  const snapOutcome = await input.invoke<PsSnapshotResponse>('fleet.snapshot', {}, { readOnly: true });
  if (!snapOutcome.ok) return daemonError(input, snapOutcome);
  const liveNodes = Array.isArray(snapOutcome.data?.nodes) ? snapOutcome.data.nodes : [];

  const resolvedTargets: Array<{ readonly requested: string; readonly id: string }> = [];
  const seenIds = new Set<string>();
  for (const query of queries) {
    const lookup = resolveJobIdPrefix(liveNodes, query);
    if (!lookup.ok) return reportLookupError(input, query, lookup);
    if (!seenIds.has(lookup.node.id)) {
      seenIds.add(lookup.node.id);
      resolvedTargets.push({ requested: query, id: lookup.node.id });
    }
  }

  const results: Array<{
    readonly requested: string;
    readonly id: string;
    readonly ok: boolean;
    readonly affected: readonly string[];
    readonly error?: string | undefined;
  }> = [];
  const allAffected = new Set<string>();
  let allOk = true;

  for (const target of resolvedTargets) {
    const outcome = await input.invoke<PsStopResponse>(
      'fleet.stop',
      { id: target.id, cascade: !noCascade },
      { explicitUserRequest: true },
    );
    if (outcome.ok) {
      const affected = Array.isArray(outcome.data?.affected) ? outcome.data.affected : [];
      for (const id of affected) allAffected.add(id);
      results.push({ requested: target.requested, id: target.id, ok: true, affected });
    } else {
      allOk = false;
      results.push({ requested: target.requested, id: target.id, ok: false, affected: [], error: outcome.error });
    }
  }

  if (input.json) {
    input.stdout(JSON.stringify({
      ok: allOk,
      cascade: !noCascade,
      affected: [...allAffected],
      results,
    }, null, 2));
    return allOk ? 0 : 1;
  }

  const outLines: string[] = [];
  for (const entry of results) {
    const safeId = sanitizeLineText(entry.id);
    if (entry.ok) {
      const count = entry.affected.length;
      const safeAffected = entry.affected.map((id) => sanitizeLineText(id));
      const suffix = count > 0 ? ` (${count} affected: ${safeAffected.join(', ')})` : ' (0 affected)';
      outLines.push(`Stopped ${safeId}${suffix}`);
    } else {
      input.stderr(`${input.program} ps stop: failed to stop ${safeId}: ${sanitizeLineText(entry.error ?? 'unknown error')}`);
    }
  }
  if (outLines.length > 0) input.stdout(outLines.join('\n'));
  return allOk ? 0 : 1;
}

async function runPsClean(input: PsCliInput, args: readonly string[]): Promise<number> {
  const usageLine = `${input.program} ps clean [--dry-run] [--orphaned] [--hung|--stalled] [--stalled-for <dur>] [--project <dir>] [--kind <kind>] [--include-detached] [--json]`;
  let dryRun = false;
  let orphanedFlag = false;
  let hungFlag = false;
  let stalledForMs: number | undefined;
  let projectRoot: string | undefined;
  let includeDetached = false;
  const kinds: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') {
      const extra = args[i + 1];
      if (extra !== undefined) return usageError(input, `unexpected argument '${extra}'.`, usageLine);
      break;
    }
    if (!token.startsWith('-')) {
      return usageError(input, `unexpected argument '${token}'.`, usageLine);
    }
    const { name, inline } = splitOpt(token);
    switch (name) {
      case '--dry-run':
        if (inline !== undefined) return usageError(input, '--dry-run takes no value.', usageLine);
        dryRun = true;
        break;
      case '--orphaned':
        if (inline !== undefined) return usageError(input, '--orphaned takes no value.', usageLine);
        orphanedFlag = true;
        break;
      case '--hung':
      case '--stalled':
        if (inline !== undefined) return usageError(input, `${name} takes no value.`, usageLine);
        hungFlag = true;
        break;
      case '--include-detached':
        if (inline !== undefined) return usageError(input, '--include-detached takes no value.', usageLine);
        includeDetached = true;
        break;
      case '--stalled-for': {
        const res = takeValue(args, i, name, inline);
        if (!res.ok) return usageError(input, res.error, usageLine);
        const parsed = parseDurationMs(res.value);
        if (parsed === undefined) return usageError(input, `--stalled-for '${res.value}' must be a positive duration (e.g. 5m, 300s).`, usageLine);
        stalledForMs = parsed;
        i = res.nextIndex;
        break;
      }
      case '--project': {
        const res = takeValue(args, i, name, inline);
        if (!res.ok) return usageError(input, res.error, usageLine);
        projectRoot = res.value;
        i = res.nextIndex;
        break;
      }
      case '--kind': {
        const res = takeValue(args, i, name, inline);
        if (!res.ok) return usageError(input, res.error, usageLine);
        for (const piece of res.value.split(',')) {
          const k = piece.trim();
          if (k) kinds.push(k);
        }
        i = res.nextIndex;
        break;
      }
      default:
        return usageError(input, `unknown option '${name}'.`, usageLine);
    }
  }

  let resolvedProjectRoot: string | undefined;
  if (projectRoot !== undefined) {
    const trimmedProject = projectRoot.trim();
    if (!trimmedProject) {
      return usageError(input, '--project requires a non-empty value.', usageLine);
    }
    if (isPathLikeProjectFilter(trimmedProject)) {
      resolvedProjectRoot = normalizeProjectPath(resolve(input.cwd ?? process.cwd(), trimmedProject));
    } else {
      const snapOutcome = await input.invoke<PsSnapshotResponse>('fleet.snapshot', {}, { readOnly: true });
      if (!snapOutcome.ok) return daemonError(input, snapOutcome);
      const snapNodes = Array.isArray(snapOutcome.data?.nodes) ? snapOutcome.data.nodes : [];
      const matchingRoots = new Set<string>();
      for (const node of snapNodes) {
        const root = projectRootOf(node);
        if (root && basename(root) === trimmedProject) {
          matchingRoots.add(root);
        }
      }
      if (matchingRoots.size === 0) {
        if (input.json) {
          input.stdout(JSON.stringify({
            ok: true,
            dryRun,
            daemonHost: snapOutcome.data?.daemon?.host ?? '',
            inspected: 0,
            matched: [],
            stopped: 0,
            affected: [],
            skipped: 0,
          }, null, 2));
        } else {
          input.stdout(`No jobs matched project '${trimmedProject}'.`);
        }
        return 0;
      }
      if (matchingRoots.size > 1) {
        const candidates = [...matchingRoots].sort();
        const error = `project name '${trimmedProject}' is ambiguous (${candidates.length} matches: ${candidates.join(', ')}); pass the full project path.`;
        if (input.json) {
          input.stdout(JSON.stringify({ ok: false, code: 'AMBIGUOUS_PROJECT', error, candidates }, null, 2));
        } else {
          input.stderr(`${input.program} ps clean: ${error}`);
        }
        return 1;
      }
      resolvedProjectRoot = [...matchingRoots][0]!;
    }
  }

  const body: Record<string, unknown> = {
    ...(dryRun ? { dryRun: true } : {}),
    // When only one selector flag is passed, explicitly disable the other so
    // `ps clean --orphaned` never cleans hung jobs and vice versa.
    ...(orphanedFlag || hungFlag ? { orphaned: orphanedFlag, hung: hungFlag } : {}),
    ...(stalledForMs !== undefined ? { stalledForMs } : {}),
    ...(resolvedProjectRoot !== undefined ? { projectRoot: resolvedProjectRoot } : {}),
    ...(includeDetached ? { includeDetached: true } : {}),
    ...(kinds.length > 0 ? { kinds } : {}),
  };

  const outcome = await input.invoke<PsCleanResponse>('fleet.clean', body, {
    ...(dryRun ? { readOnly: true } : {}),
    explicitUserRequest: !dryRun,
  });
  if (!outcome.ok) return daemonError(input, outcome);
  const data = outcome.data;

  if (input.json) {
    input.stdout(JSON.stringify({ ok: true, ...data }, null, 2));
    return 0;
  }

  const matched = Array.isArray(data.matched) ? data.matched : [];
  if (matched.length === 0) {
    input.stdout('No orphaned or hung jobs to clean.');
    return 0;
  }

  const safeDaemonHost = sanitizeLineText(data.daemonHost);
  const lines: string[] = [
    data.dryRun
      ? `Dry run — would clean ${matched.length} job${matched.length === 1 ? '' : 's'} on ${safeDaemonHost} (inspected ${data.inspected}):`
      : `Cleaned ${data.stopped} of ${matched.length} matched job${matched.length === 1 ? '' : 's'} on ${safeDaemonHost} (inspected ${data.inspected}, affected ${data.affected.length}):`,
  ];

  const headers = ['ID', 'KIND', 'PROJECT', 'ORIGIN', 'REASON', 'ACTION', 'DETAIL'];
  const rows = matched.map((item) => [
    sanitizeLineText(item.id),
    sanitizeLineText(item.kind),
    sanitizeLineText(projectNameOf(item.projectRoot ?? item.origin?.projectRoot)) || '-',
    formatProcessOrigin(item.origin, data.daemonHost),
    sanitizeLineText(item.reason),
    data.dryRun ? 'would-stop' : item.stopped ? 'stopped' : 'skipped',
    collapseLine(item.detail, 60),
  ]);
  lines.push(...renderTable(headers, rows));
  input.stdout(lines.join('\n'));
  return 0;
}

async function runPsWait(input: PsCliInput, args: readonly string[]): Promise<number> {
  const usageLine = `${input.program} ps wait <id-or-prefix> [--timeout <dur>] [--json]`;
  let timeoutMs: number | undefined;
  const positionals: string[] = [];

  let literalsOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (!literalsOnly && token === '--') {
      literalsOnly = true;
      continue;
    }
    if (!literalsOnly && token.startsWith('-') && token !== '-') {
      const { name, inline } = splitOpt(token);
      if (name === '--timeout') {
        const res = takeValue(args, i, name, inline);
        if (!res.ok) return usageError(input, res.error, usageLine);
        const parsed = parseDurationMs(res.value);
        if (parsed === undefined) return usageError(input, `--timeout '${res.value}' must be a positive duration (e.g. 30s, 5m).`, usageLine);
        timeoutMs = parsed;
        i = res.nextIndex;
      } else {
        return usageError(input, `unknown option '${name}'.`, usageLine);
      }
      continue;
    }
    positionals.push(token);
  }

  if (positionals.length !== 1) {
    return usageError(input, positionals.length === 0 ? 'wait requires a job id or prefix.' : 'wait takes only one job id or prefix.', usageLine);
  }
  const query = positionals[0]!;
  const nowFn = input.now ?? (() => Date.now());
  const sleepFn = input.sleep ?? defaultSleep;
  const pollIntervalMs = input.pollIntervalMs ?? 1_000;
  const startedWaitAt = nowFn();

  const initialSnap = await input.invoke<PsSnapshotResponse>('fleet.snapshot', {}, { readOnly: true });
  if (!initialSnap.ok) return daemonError(input, initialSnap);
  const liveNodes = Array.isArray(initialSnap.data?.nodes) ? initialSnap.data.nodes : [];

  let lookup = resolveJobIdPrefix(liveNodes, query);
  if (!lookup.ok && lookup.reason === 'not-found') {
    const archivedOutcome = await input.invoke<PsArchivedListResponse>('fleet.archived.list', {}, { readOnly: true });
    if (archivedOutcome.ok && Array.isArray(archivedOutcome.data?.nodes)) {
      lookup = resolveJobIdPrefix(mergeSnapshotAndArchived(liveNodes, archivedOutcome.data.nodes), query);
    }
  }
  if (!lookup.ok) return reportLookupError(input, query, lookup);

  let current = lookup.node;
  const targetId = current.id;

  const finish = (node: ProcessNode): number => {
    const succeeded = SUCCESS_TERMINAL_STATES.has(node.state);
    if (input.json) {
      input.stdout(JSON.stringify({
        ok: succeeded,
        id: node.id,
        kind: node.kind,
        state: node.state,
        label: node.label,
        elapsedMs: node.elapsedMs,
        job: node,
      }, null, 2));
    } else {
      input.stdout(`${sanitizeLineText(node.id)}  ${sanitizeLineText(node.state)}  ${formatElapsed(Math.max(0, node.elapsedMs))}  ${collapseLine(node.label, 80)}`);
    }
    return succeeded ? 0 : 1;
  };

  if (isTerminalProcessState(current.state)) {
    return finish(current);
  }

  const controller = new AbortController();
  const onExternalAbort = (): void => { controller.abort(); };
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const onSig = (): void => { controller.abort(); };
  const attachSignals = input.signal === undefined && typeof process !== 'undefined' && typeof process.on === 'function';
  if (attachSignals) {
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
  }

  try {
    while (!controller.signal.aborted) {
      const elapsedWait = nowFn() - startedWaitAt;
      if (timeoutMs !== undefined && elapsedWait >= timeoutMs) {
        const error = `timed out waiting for ${targetId} after ${formatElapsed(timeoutMs)} (last state: ${current.state})`;
        if (input.json) {
          input.stdout(JSON.stringify({
            ok: false,
            code: 'TIMEOUT',
            id: targetId,
            state: current.state,
            elapsedMs: elapsedWait,
            error,
          }, null, 2));
        } else {
          input.stderr(`${input.program} ps wait: ${error}`);
        }
        return 124;
      }

      const remaining = timeoutMs !== undefined ? Math.max(1, timeoutMs - elapsedWait) : pollIntervalMs;
      await sleepFn(Math.min(pollIntervalMs, remaining), controller.signal);
      if (controller.signal.aborted) break;

      const snap = await input.invoke<PsSnapshotResponse>('fleet.snapshot', {}, { readOnly: true });
      if (!snap.ok) return daemonError(input, snap);
      const nodes = Array.isArray(snap.data?.nodes) ? snap.data.nodes : [];
      let found = nodes.find((node) => node.id === targetId);
      if (!found) {
        const archived = await input.invoke<PsArchivedListResponse>('fleet.archived.list', {}, { readOnly: true });
        if (archived.ok && Array.isArray(archived.data?.nodes)) {
          found = archived.data.nodes.find((node) => node.id === targetId);
        }
      }
      if (!found) {
        const error = `job ${targetId} disappeared before reaching a terminal state`;
        if (input.json) {
          input.stdout(JSON.stringify({ ok: false, code: 'JOB_GONE', id: targetId, error }, null, 2));
        } else {
          input.stderr(`${input.program} ps wait: ${error}`);
        }
        return 1;
      }
      current = found;
      if (isTerminalProcessState(current.state)) {
        return finish(current);
      }
    }
    return 130;
  } finally {
    if (input.signal) input.signal.removeEventListener('abort', onExternalAbort);
    if (attachSignals) {
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
    }
  }
}

const PS_VALUED_OPTIONS: ReadonlySet<string> = new Set(
  PS_COMMAND_OPTIONS.filter((spec) => spec.takesValue).flatMap((spec) => spec.tokens),
);

function findPsSubcommandIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '--') return -1;
    if (!token.startsWith('-') || token === '-') return i;
    const { name, inline } = splitOpt(token);
    if (inline === undefined) {
      const next = args[i + 1];
      if (PS_VALUED_OPTIONS.has(name)) {
        if (next !== undefined && (!next.startsWith('-') || next === '-')) i += 1;
      } else if (name === '--watch') {
        if (next !== undefined && /^\d+(?:\.\d+)?(?:ms|s|m|h)?$/i.test(next)) i += 1;
      }
    }
  }
  return -1;
}

/**
 * Execute `ps [list|inspect|stop|clean|wait] ...` against a daemon target.
 * Returns Unix exit codes: 0 success, 1 runtime/daemon/not-found/ambiguous
 * failure, 2 usage error, 124 timeout (`ps wait --timeout`), 130 interrupted.
 */
export async function runPsCli(input: PsCliInput): Promise<number> {
  const subIndex = findPsSubcommandIndex(input.args);
  if (subIndex < 0) {
    return runPsList(input, input.args);
  }
  const sub = input.args[subIndex]!;
  const rest = [...input.args.slice(0, subIndex), ...input.args.slice(subIndex + 1)];
  switch (sub) {
    case 'list':
      return runPsList(input, rest);
    case 'inspect':
      return runPsInspect(input, rest);
    case 'stop':
      return runPsStop(input, rest);
    case 'clean':
      return runPsClean(input, rest);
    case 'wait':
      return runPsWait(input, rest);
    default:
      return usageError(
        input,
        `'${sub}' is not a ps subcommand; use list, inspect, stop, clean, or wait.`,
        `${input.program} ps [list|inspect <id>|stop <id...>|clean|wait <id>] [options]`,
      );
  }
}
