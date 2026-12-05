/**
 * Command and inspection receipt extraction, merging, and compaction.
 */
import { readBodyWithHostEvidence, returnedReadRows } from '../tools/read/observation.js';
import type { ToolResult } from '../types/tools.js';
import {
  COMMAND_HEAD_LINES,
  COMMAND_LINE_CAP_CHARS,
  headAndTail,
  type CommandExecutionReceipt,
  type ContractTurnRecord,
  type EvidenceCommand,
} from './evidence-types.js';

function commandText(item: unknown): string | null {
  if (item === null || typeof item !== 'object') return null;
  const { cmd, cmd_base64: encoded } = item as { cmd?: unknown; cmd_base64?: unknown };
  if (typeof cmd === 'string') return cmd;
  if (typeof encoded === 'string') return Buffer.from(encoded, 'base64').toString('utf-8');
  return null;
}

function capLine(text: string): string {
  return text.length <= COMMAND_LINE_CAP_CHARS ? text : `${text.slice(0, COMMAND_LINE_CAP_CHARS)}...`;
}

/** The first COMMAND_HEAD_LINES lines of `text`, each capped. */
export function headLines(text: string, count = COMMAND_HEAD_LINES): string {
  return text.split('\n').slice(0, count).map(capLine).join('\n');
}

/** Read-only inspection tools whose outputs substantiate discovery, count, and search claims. */
const INSPECTION_EVIDENCE_TOOLS: ReadonlySet<string> = new Set(['find', 'analyze', 'repo_map', 'inspect', 'symbols', 'outline']);
/** Keep inspection receipts concise so check states stay inside Jev's 32k normal-context window. */
const INSPECTION_OUTPUT_CAP_CHARS = 4_500;
/** Structural `read` extraction modes that `foldTurnReads` does not store as verbatim source lines. */
const STRUCTURAL_READ_EXTRACTS: ReadonlySet<string> = new Set(['outline', 'symbols', 'ast']);

export function isInspectionReceipt(command: Pick<EvidenceCommand, 'command'>): boolean {
  return command.command.startsWith('tool:');
}

function commonDirectoryPrefix(items: readonly string[]): string {
  if (items.length === 0) return '';
  const firstParts = items[0]!.split('/');
  // Only consider directory segments (exclude the filename itself).
  let prefixLen = Math.max(0, firstParts.length - 1);
  for (let i = 1; i < items.length && prefixLen > 0; i++) {
    const parts = items[i]!.split('/');
    const maxLen = Math.min(prefixLen, Math.max(0, parts.length - 1));
    let matched = 0;
    while (matched < maxLen && parts[matched] === firstParts[matched]) matched++;
    prefixLen = matched;
  }
  return prefixLen > 0 ? firstParts.slice(0, prefixLen).join('/') : '';
}

function summarizeStringPaths(items: readonly string[]): Record<string, unknown> {
  const rootFiles: string[] = [];
  const dotfiles: string[] = [];
  const extensionless: string[] = [];
  const byExtension = new Map<string, number>();
  const byDirectory = new Map<string, number>();
  const prefix = commonDirectoryPrefix(items);
  const stripPrefix = prefix.length > 0 ? `${prefix}/` : '';
  let testFileCount = 0;
  for (const item of items) {
    const slash = item.lastIndexOf('/');
    const base = slash === -1 ? item : item.slice(slash + 1);
    if (slash === -1) rootFiles.push(item);
    const rel = stripPrefix.length > 0 && item.startsWith(stripPrefix) ? item.slice(stripPrefix.length) : item;
    const relSlash = rel.lastIndexOf('/');
    const relDir = relSlash === -1 ? '.' : rel.slice(0, relSlash);
    // Group relative to the shared package/root prefix at 2 segments so source areas
    // like `src/ai`, `src/net`, `src/replay`, `src/screens` remain visible.
    const dirKey = relDir === '.' ? '.' : relDir.split('/').slice(0, 2).join('/');
    byDirectory.set(dirKey, (byDirectory.get(dirKey) ?? 0) + 1);
    if (/(?:^|\.)(?:test|spec)\.[^./]+$/i.test(base)) testFileCount += 1;
    if (base.startsWith('.')) {
      dotfiles.push(item);
    } else {
      const dot = base.lastIndexOf('.');
      if (dot <= 0) extensionless.push(item);
      else {
        const ext = base.slice(dot).toLowerCase();
        byExtension.set(ext, (byExtension.get(ext) ?? 0) + 1);
      }
    }
  }
  const topDirs = Object.fromEntries([...byDirectory.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24));
  const topExts = Object.fromEntries([...byExtension.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12));
  return {
    total: items.length,
    ...(prefix.length > 0 ? { commonPrefix: prefix } : {}),
    ...(rootFiles.length > 0 ? { rootFileCount: rootFiles.length, rootFiles: rootFiles.slice(0, 30) } : {}),
    testFileCount,
    dotfileCount: dotfiles.length,
    ...(dotfiles.length > 0 ? { sampleDotfiles: dotfiles.slice(0, 12) } : {}),
    extensionlessCount: extensionless.length,
    ...(extensionless.length > 0 ? { sampleExtensionless: extensionless.slice(0, 12) } : {}),
    byDirectory: topDirs,
    byExtension: topExts,
    sample: [...items.slice(0, 6), `... (${items.length} total) ...`, ...items.slice(-4)],
  };
}

const WORKTREE_ROOT_PREFIX_RE = /^.*?\/\.goodvibes\/\.worktrees\/[^/]+\/[^/]+\//;
const WORKTREE_ROOT_EXACT_RE = /^.*?\/\.goodvibes\/\.worktrees\/[^/]+\/[^/]+\/?$/;

function stripFindPathPrefix(value: string, rootPrefix: string | undefined): string {
  if (rootPrefix !== undefined && value.startsWith(rootPrefix)) return value.slice(rootPrefix.length);
  if (WORKTREE_ROOT_PREFIX_RE.test(value)) return value.replace(WORKTREE_ROOT_PREFIX_RE, '');
  return value;
}

function isFileStatEntry(entry: unknown): entry is { readonly file: string } {
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as { file?: unknown }).file === 'string'
    && !('line' in entry);
}

function compactFindJson(value: unknown, rootPrefix?: string): unknown {
  if (typeof value === 'string') return stripFindPathPrefix(value, rootPrefix);
  if (Array.isArray(value)) {
    const normalized = value.map(entry => compactFindJson(entry, rootPrefix));
    if (normalized.length > 20) {
      if (normalized.every((entry): entry is string => typeof entry === 'string')) {
        return summarizeStringPaths(normalized);
      }
      if (normalized.every(isFileStatEntry)) {
        return summarizeStringPaths(normalized.map(entry => entry.file));
      }
      return [...normalized.slice(0, 6), `... (${normalized.length} total items) ...`, ...normalized.slice(-4)];
    }
    return normalized;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const rawRoot = typeof record['root'] === 'string' && record['root'].length > 0 ? record['root'] : undefined;
    const nextPrefix = rawRoot !== undefined ? (rawRoot.endsWith('/') ? rawRoot : `${rawRoot}/`) : rootPrefix;
    const hasData = 'files' in record || 'matches' in record || 'count' in record || 'total' in record;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      // Verbose tool hint warnings (e.g. nested .gitignore notices) bloat find receipts without substantiating claims.
      if (key === 'warnings' && hasData) continue;
      if (key === 'root' && typeof entry === 'string') {
        out[key] = WORKTREE_ROOT_EXACT_RE.test(entry) ? '.' : entry;
        continue;
      }
      out[key] = compactFindJson(entry, nextPrefix);
    }
    return out;
  }
  return value;
}

function compactInspectionHead(toolName: string, raw: string): string {
  if (toolName === 'find' && raw.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      const compact = JSON.stringify(compactFindJson(parsed));
      return headAndTail(compact, INSPECTION_OUTPUT_CAP_CHARS);
    } catch {
      return headAndTail(raw, INSPECTION_OUTPUT_CAP_CHARS);
    }
  }
  if (raw.length <= INSPECTION_OUTPUT_CAP_CHARS) return raw;
  return headAndTail(raw, INSPECTION_OUTPUT_CAP_CHARS);
}

function readInspectionEntry(result: ToolResult | undefined): EvidenceCommand | null {
  if (!result?.success || !result.output) return null;
  const body = readBodyWithHostEvidence(result) as { success?: boolean; files?: unknown[] } | undefined;
  if (body?.success !== true || !Array.isArray(body.files)) return null;
  const sections: string[] = [];
  const paths: string[] = [];
  for (const value of body.files) {
    if (!value || typeof value !== 'object') continue;
    const file = value as {
      path?: unknown; extract?: unknown; content?: unknown; lineCount?: unknown;
      byteSize?: unknown; error?: unknown; binary?: unknown; readObservation?: unknown;
    };
    if (typeof file.path !== 'string' || file.error) continue;
    const extract = typeof file.extract === 'string' ? file.extract : 'content';
    const lineCount = typeof file.lineCount === 'number' && Number.isSafeInteger(file.lineCount) ? file.lineCount : undefined;
    const byteSize = typeof file.byteSize === 'number' && Number.isSafeInteger(file.byteSize) ? file.byteSize : undefined;
    if (STRUCTURAL_READ_EXTRACTS.has(extract) && typeof file.content === 'string' && !file.binary) {
      paths.push(file.path);
      const meta = lineCount !== undefined ? `extract=${extract}, lineCount=${lineCount}` : `extract=${extract}`;
      sections.push(`=== ${file.path} (${meta}) ===\n${file.content}`);
      continue;
    }
    const returnedCount = typeof file.content === 'string'
      ? returnedReadRows({ content: file.content, readObservation: file.readObservation }).length
      : 0;
    const isPartialOrMeta = file.binary === true
      || typeof file.content !== 'string'
      || (lineCount !== undefined && lineCount > 0 && returnedCount < lineCount);
    if (isPartialOrMeta && (lineCount !== undefined || byteSize !== undefined || file.binary === true)) {
      paths.push(file.path);
      const parts = [
        ...(lineCount !== undefined ? [`lineCount=${lineCount}`] : []),
        ...(byteSize !== undefined ? [`byteSize=${byteSize}`] : []),
        `extract=${extract}`,
        ...(file.binary === true ? ['binary=true'] : []),
      ];
      sections.push(`${file.path}: ${parts.join(', ')}`);
    }
  }
  if (sections.length === 0) return null;
  const labelPaths = paths.length <= 4 ? paths.join(', ') : `${paths.slice(0, 4).join(', ')} (+${paths.length - 4} more)`;
  return {
    command: capLine(`tool:read:inspection ${labelPaths}`),
    success: true,
    head: headAndTail(sections.join('\n\n'), INSPECTION_OUTPUT_CAP_CHARS),
  };
}

function inspectionToolEntry(
  call: { readonly name: string; readonly arguments: Record<string, unknown> },
  result: ToolResult | undefined,
): EvidenceCommand | null {
  if (call.name === 'read') return readInspectionEntry(result);
  if (!INSPECTION_EVIDENCE_TOOLS.has(call.name)) return null;
  let argsText = '';
  try { argsText = JSON.stringify(call.arguments ?? {}); } catch { argsText = ''; }
  const raw = result?.output ?? result?.error ?? '';
  return {
    command: capLine(argsText && argsText !== '{}' ? `tool:${call.name} ${argsText}` : `tool:${call.name}`),
    success: result?.success === true,
    head: compactInspectionHead(call.name, raw),
  };
}

/** Every `exec` and read-only inspection tool call in the turns: its invocation, success, and captured output. */
export function commandsFromTurns(turns: readonly ContractTurnRecord[]): EvidenceCommand[] {
  const commands: EvidenceCommand[] = [];
  for (const turn of turns) {
    turn.toolCalls.forEach((call, index) => {
      const result = turn.results[index];
      if (call.name === 'exec') {
        const items = Array.isArray(call.arguments['commands']) ? (call.arguments['commands'] as unknown[]) : [];
        const text = items.map(commandText).filter((value): value is string => value !== null).join('\n');
        if (text.length === 0) return;
        commands.push({ command: capLine(text), success: result?.success === true, head: headLines(result?.output ?? result?.error ?? '') });
        return;
      }
      const inspection = inspectionToolEntry(call, result);
      if (inspection !== null) commands.push(inspection);
    });
  }
  return commands;
}

/** Keep distinct executions even when their command text and output are identical. */
export function commandReceiptsFromTurns(agentId: string, turns: readonly ContractTurnRecord[]): CommandExecutionReceipt[] {
  return turns.flatMap(turn => turn.toolCalls.flatMap((call, index) => {
    const result = turn.results[index];
    if ((call.name !== 'exec' && call.name !== 'read' && !INSPECTION_EVIDENCE_TOOLS.has(call.name)) || !result) return [];
    return commandsFromTurns([{ ...turn, toolCalls: [call], results: [result] }])
      .map(command => ({ ...command, agentId, turn: turn.turn, callIndex: index, callId: result.callId }));
  }));
}

/** Merge by execution identity; replaying a receipt does not repeat a command. */
export function mergeCommandReceipts(previous: readonly CommandExecutionReceipt[], current: readonly CommandExecutionReceipt[]): CommandExecutionReceipt[] {
  const receipts = new Map<string, CommandExecutionReceipt>();
  for (const receipt of [...previous, ...current]) {
    const key = JSON.stringify([receipt.agentId, receipt.turn, receipt.callIndex, receipt.callId]);
    const retained = receipts.get(key);
    if (retained && (retained.command !== receipt.command || retained.success !== receipt.success || retained.head !== receipt.head)) {
      throw new Error('Conflicting command execution receipts');
    }
    receipts.set(key, receipt);
  }
  return [...receipts.values()];
}

function isFileInventoryReceipt(command: Pick<EvidenceCommand, 'command'>): boolean {
  return command.command.startsWith('tool:find ') && command.command.includes('"mode":"files"');
}

function isPureFileInventoryReceipt(command: Pick<EvidenceCommand, 'command'>): boolean {
  return isFileInventoryReceipt(command) && !command.command.includes('"mode":"content"');
}

/**
 * Distill verbose `tool:read:inspection` (outline/symbols/ast/binary/lineCount) and
 * `tool:find` content-search receipts into compact, zero-truncation-noise ledger entries
 * so `unit-quality` always sees proof of structural/binary/search inspections without
 * 20-30 KB of truncated body dumps poisoning `unit-judge`.
 */
function summarizeNonInventoryInspections(
  commands: readonly EvidenceCommand[],
  options: { readonly readCap?: number; readonly searchCap?: number } = {},
): EvidenceCommand[] {
  const readCap = options.readCap ?? 2_600;
  const searchCap = options.searchCap ?? 1_400;
  const inspectedFiles = new Map<string, string>();
  const contentSearches = new Set<string>();

  for (const cmd of commands) {
    if (!cmd.success) continue;
    if (cmd.command.startsWith('tool:read:inspection-summary ')) {
      for (const line of cmd.head.split('\n')) {
        const match = /^([^\s(][^\n(]*?) \(([^)]+)\)$/.exec(line.trim());
        if (match && !inspectedFiles.has(match[1]!)) inspectedFiles.set(match[1]!, match[2]!);
      }
      continue;
    }
    if (cmd.command.startsWith('tool:find:content-summary ')) {
      for (const line of cmd.head.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) contentSearches.add(trimmed);
      }
      continue;
    }
    if (cmd.command.startsWith('tool:read:inspection ')) {
      for (const match of cmd.head.matchAll(/^=== ([^\n]+) \(([^)]+)\) ===/gm)) {
        inspectedFiles.set(match[1]!, match[2]!);
      }
      for (const match of cmd.head.matchAll(/^([^\s:][^\n:]*): ((?:lineCount|byteSize|extract|binary)[^\n]*)$/gm)) {
        if (!inspectedFiles.has(match[1]!)) inspectedFiles.set(match[1]!, match[2]!);
      }
      continue;
    }
    if (cmd.command.startsWith('tool:find ') && cmd.command.includes('"mode":"content"')) {
      contentSearches.add(cmd.command.slice('tool:find '.length, 240));
    }
  }

  const summaries: EvidenceCommand[] = [];
  if (inspectedFiles.size > 0) {
    const lines: string[] = [];
    let chars = 0;
    for (const [path, meta] of inspectedFiles) {
      const line = `${path} (${meta})`;
      if (lines.length > 0 && chars + line.length + 1 > readCap) {
        lines.push(`(+${inspectedFiles.size - lines.length} more inspected files)`);
        break;
      }
      lines.push(line);
      chars += line.length + 1;
    }
    summaries.push({
      command: `tool:read:inspection-summary (${inspectedFiles.size} files structurally/metadata-inspected)`,
      success: true,
      head: lines.join('\n'),
    });
  }
  if (contentSearches.size > 0) {
    const lines: string[] = [];
    let chars = 0;
    for (const query of contentSearches) {
      if (lines.length > 0 && chars + query.length + 1 > searchCap) {
        lines.push(`(+${contentSearches.size - lines.length} more content searches)`);
        break;
      }
      lines.push(query);
      chars += query.length + 1;
    }
    summaries.push({
      command: `tool:find:content-summary (${contentSearches.size} content searches executed)`,
      success: true,
      head: lines.join('\n'),
    });
  }
  return summaries;
}

function isCountOnlyOrTinyInventory(head: string): boolean {
  const trimmed = head.trim();
  if (trimmed.length < 45) return true;
  if (trimmed.length < 140 && !trimmed.includes('/') && !/\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|rs|go|sh|ya?ml)\b/.test(trimmed)) {
    return true;
  }
  return false;
}

function inventoryDedupKey(head: string): string {
  // Normalize out the outer single-query alias key (e.g. `{"s":{...}}` vs `{"inventory":{...}}`)
  // so identical `mode: "files"` inventories returned under different query IDs collapse to one.
  return head.trim().replace(/^\{\s*"[^"]+"\s*:/, '{":":');
}

function summarizeFileInventories(inventories: readonly EvidenceCommand[], cap = 1_600): EvidenceCommand[] {
  if (inventories.length === 0) return [];
  const lines: string[] = [];
  let chars = 0;
  for (const inv of inventories) {
    const queryPreview = inv.command.startsWith('tool:find ')
      ? inv.command.slice('tool:find '.length, 180)
      : inv.command.slice(0, 180);
    const totalMatch = /"total"\s*:\s*(\d+)/.exec(inv.head);
    const prefixMatch = /"commonPrefix"\s*:\s*"([^"]+)"/.exec(inv.head);
    const dotMatch = /"dotfileCount"\s*:\s*(\d+)/.exec(inv.head);
    const testMatch = /"testFileCount"\s*:\s*(\d+)/.exec(inv.head);
    const meta = [
      totalMatch ? `total=${totalMatch[1]}` : '',
      prefixMatch ? `prefix=${prefixMatch[1]}` : '',
      testMatch ? `tests=${testMatch[1]}` : '',
      dotMatch ? `dotfiles=${dotMatch[1]}` : '',
    ].filter(Boolean).join(', ');
    const line = meta ? `${queryPreview} => ${meta}` : `${queryPreview} => ${inv.head.slice(0, 120).replace(/\s+/g, ' ')}`;
    if (lines.length > 0 && chars + line.length + 1 > cap) {
      lines.push(`(+${inventories.length - lines.length} more file-inventory queries)`);
      break;
    }
    lines.push(line);
    chars += line.length + 1;
  }
  return [{
    command: `tool:find:files-summary (${inventories.length} unique file-inventory queries executed)`,
    success: true,
    head: lines.join('\n'),
  }];
}

/** Deduplicate and bound inspection receipts while preserving every shell `exec` command, shell failure,
 * unique `mode: "files"` inventories, and compact structural/binary/content-search ledgers. */
export function compactCompletionCommands(
  commands: readonly EvidenceCommand[],
  options: {
    readonly perInventoryCap?: number;
    readonly totalInventoryCap?: number;
    readonly maxInventories?: number;
    readonly readSummaryCap?: number;
    readonly searchSummaryCap?: number;
    readonly summarizeInventories?: boolean;
    readonly keepFailedInspections?: boolean;
  } = {},
): EvidenceCommand[] {
  const perInventoryCap = options.perInventoryCap ?? 1_800;
  const totalInventoryCap = options.totalInventoryCap ?? 8_000;
  const maxInventories = options.maxInventories ?? (totalInventoryCap <= 3_600 ? 2 : 4);
  const hasPopulatedInventory = commands.some(cmd => cmd.success && isFileInventoryReceipt(cmd) && !isCountOnlyOrTinyInventory(cmd.head));
  const hasSuccessfulInspection = hasPopulatedInventory
    || commands.some(cmd => cmd.success && isInspectionReceipt(cmd));
  const seenInventoryKeys = new Set<string>();
  const keptInventories: EvidenceCommand[] = [];
  const execAndFailed: EvidenceCommand[] = [];
  for (const cmd of commands) {
    if (!isInspectionReceipt(cmd)) {
      // Shell exec commands (passing or failing) are always preserved verbatim.
      execAndFailed.push(cmd);
      continue;
    }
    if (!cmd.success) {
      // Transient tool:find / tool:read exploration hiccups (e.g. regex typos or symlink warnings)
      // are dropped once subsequent successful inspections exist so they never poison acceptance.
      if (options.keepFailedInspections === true || !hasSuccessfulInspection) {
        execAndFailed.push(cmd);
      }
      continue;
    }
    if (!isFileInventoryReceipt(cmd)) continue;
    if (hasPopulatedInventory && isCountOnlyOrTinyInventory(cmd.head)) continue;
    const headKey = inventoryDedupKey(cmd.head);
    if (seenInventoryKeys.has(headKey)) continue;
    seenInventoryKeys.add(headKey);
    keptInventories.push(cmd.head.length > perInventoryCap ? { ...cmd, head: headAndTail(cmd.head, perInventoryCap) } : cmd);
  }
  // Prefer pure mode:files inventories first, then most recent unique inventories within totalInventoryCap.
  const orderedInventories = [
    ...keptInventories.filter(isPureFileInventoryReceipt),
    ...keptInventories.filter(cmd => !isPureFileInventoryReceipt(cmd)),
  ];
  const boundedInventories: EvidenceCommand[] = options.summarizeInventories === true
    ? summarizeFileInventories(orderedInventories, Math.min(totalInventoryCap, 1_600))
    : (() => {
        const result: EvidenceCommand[] = [];
        let invChars = 0;
        for (const inv of orderedInventories) {
          if (result.length >= maxInventories) break;
          const cost = inv.command.length + inv.head.length;
          if (result.length > 0 && invChars + cost > totalInventoryCap) continue;
          result.push(inv);
          invChars += cost;
        }
        return result;
      })();
  const summaries = summarizeNonInventoryInspections(commands, {
    ...(options.readSummaryCap === undefined ? {} : { readCap: options.readSummaryCap }),
    ...(options.searchSummaryCap === undefined ? {} : { searchCap: options.searchSummaryCap }),
  });
  return [...execAndFailed, ...boundedInventories, ...summaries];
}
