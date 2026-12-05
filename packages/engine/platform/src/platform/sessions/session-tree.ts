import { randomUUID } from 'node:crypto';
import type { ConversationMessageSnapshot } from '../core/conversation.js';

/** Schema version for JSONL session files containing DAG tree entries, labels, and branch summaries. */
export const SESSION_TREE_SCHEMA_VERSION = 3;

export interface SessionTreeBaseEntry {
  readonly id: string;
  readonly parentId: string | null;
  readonly timestamp: number;
}

export interface SessionTreeMessageEntry extends SessionTreeBaseEntry {
  readonly type: 'message';
  readonly message: ConversationMessageSnapshot;
}

export interface SessionTreeCompactionEntry extends SessionTreeBaseEntry {
  readonly type: 'compaction';
  readonly summary: string;
  readonly firstKeptEntryId: string | null;
  readonly tokensBefore: number;
  readonly readFiles?: readonly string[] | undefined;
  readonly modifiedFiles?: readonly string[] | undefined;
}

export interface SessionTreeBranchSummaryEntry extends SessionTreeBaseEntry {
  readonly type: 'branch_summary';
  readonly fromId: string;
  readonly summary: string;
  readonly readFiles?: readonly string[] | undefined;
  readonly modifiedFiles?: readonly string[] | undefined;
}

export interface SessionTreeModelChangeEntry extends SessionTreeBaseEntry {
  readonly type: 'model_change';
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel?: string | undefined;
}

export interface SessionTreeRouteStateEntry extends SessionTreeBaseEntry {
  readonly type: 'route_state';
  readonly routerId: string;
  readonly state: unknown;
}

export interface SessionTreeCodemodeStoreEntry extends SessionTreeBaseEntry {
  readonly type: 'codemode_store';
  readonly entries: Readonly<Record<string, unknown>>;
}

export interface SessionTreeLabelEntry extends SessionTreeBaseEntry {
  readonly type: 'label';
  readonly targetId: string;
  readonly label: string;
}

export interface SessionTreeCustomEntry extends SessionTreeBaseEntry {
  readonly type: 'custom';
  readonly customType: string;
  readonly data: unknown;
}

export type SessionTreeEntry =
  | SessionTreeMessageEntry
  | SessionTreeCompactionEntry
  | SessionTreeBranchSummaryEntry
  | SessionTreeModelChangeEntry
  | SessionTreeRouteStateEntry
  | SessionTreeCodemodeStoreEntry
  | SessionTreeLabelEntry
  | SessionTreeCustomEntry;

export interface SessionTreeState {
  readonly entries: readonly SessionTreeEntry[];
  readonly activeLeafId: string | null;
}

export interface SessionTreeLabelInfo {
  readonly targetId: string;
  readonly label: string;
  readonly timestamp: number;
}

export interface SessionTreeViewNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly type: SessionTreeEntry['type'];
  readonly role?: ConversationMessageSnapshot['role'] | undefined;
  readonly preview: string;
  readonly label?: string | undefined;
  readonly isOnActivePath: boolean;
  readonly isActiveLeaf: boolean;
  readonly childCount: number;
  readonly timestamp: number;
}

export interface SessionTreeFileSummary {
  readonly readFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
}

function makeEntryId(): string {
  return `ent_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

const DANGEROUS_CODEMODE_STORE_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

function sanitizeCodemodeStoreEntries(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const clean = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(raw, key) || DANGEROUS_CODEMODE_STORE_KEYS.has(key)) continue;
    clean[key] = structuredClone(raw[key]);
  }
  return clean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return items.length > 0 ? items : undefined;
}

function messageTextPreview(message: ConversationMessageSnapshot): string {
  if (message.role === 'user') {
    const raw = typeof message.content === 'string'
      ? message.content
      : message.content.map((part) => (part.type === 'text' ? part.text : '[image]')).join(' ');
    return raw.replace(/\s+/g, ' ').trim().slice(0, 96) || '(empty user turn)';
  }
  if (message.role === 'assistant') {
    const text = message.content.replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 96);
    const count = message.toolCalls?.length ?? 0;
    return count > 0 ? `[${count} tool call${count === 1 ? '' : 's'}]` : '(empty reply)';
  }
  if (message.role === 'tool') {
    const name = message.toolName ?? 'tool';
    return `${name}: ${message.content.replace(/\s+/g, ' ').trim().slice(0, 80)}`;
  }
  return message.content.replace(/\s+/g, ' ').trim().slice(0, 96) || '(system)';
}

function entryPreview(entry: SessionTreeEntry): string {
  switch (entry.type) {
    case 'message': return messageTextPreview(entry.message);
    case 'compaction': return `Compacted (${entry.tokensBefore} tokens): ${entry.summary.replace(/\s+/g, ' ').slice(0, 72)}`;
    case 'branch_summary': return `Branch summary from ${entry.fromId}: ${entry.summary.replace(/\s+/g, ' ').slice(0, 64)}`;
    case 'model_change': return `Model -> ${entry.provider}:${entry.model}${entry.thinkingLevel ? ` (${entry.thinkingLevel})` : ''}`;
    case 'route_state': return `Route state (${entry.routerId})`;
    case 'codemode_store': return `Codemode store (${Object.keys(entry.entries).length} keys)`;
    case 'label': return entry.label ? `Label ${entry.targetId}: ${entry.label}` : `Clear label on ${entry.targetId}`;
    case 'custom': return `Custom (${entry.customType})`;
  }
}

const READ_BRANCH_TOOLS = new Set(['read', 'find', 'inspect', 'analyze', 'repo_map']);
const WRITE_BRANCH_TOOLS = new Set(['edit', 'write', 'apply_patch', 'notebook_edit']);

function collectFilePathsFromArgs(args: Record<string, unknown>, out: Set<string>): void {
  for (const key of ['path', 'file', 'file_path', 'filePath', 'target', 'targetPath']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) out.add(val.trim());
  }
  for (const listKey of ['files', 'edits', 'paths', 'queries']) {
    const list = args[listKey];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === 'string' && item.trim().length > 0) {
        out.add(item.trim());
      } else if (isPlainRecord(item)) {
        collectFilePathsFromArgs(item, out);
      }
    }
  }
}

function extractFilePathsFromArgs(args: Record<string, unknown>): string[] {
  const out = new Set<string>();
  collectFilePathsFromArgs(args, out);
  return [...out];
}

/** Extract cumulative read and modified file paths from a sequence of session tree entries. */
export function collectBranchFiles(entries: readonly SessionTreeEntry[]): SessionTreeFileSummary {
  const readSet = new Set<string>();
  const modifiedSet = new Set<string>();
  for (const entry of entries) {
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      for (const p of entry.readFiles ?? []) readSet.add(p);
      for (const p of entry.modifiedFiles ?? []) modifiedSet.add(p);
      continue;
    }
    if (entry.type !== 'message' || entry.message.role !== 'assistant' || !entry.message.toolCalls) continue;
    for (const tc of entry.message.toolCalls) {
      const paths = extractFilePathsFromArgs(tc.arguments);
      const lower = tc.name.toLowerCase();
      if (READ_BRANCH_TOOLS.has(lower)) {
        for (const p of paths) readSet.add(p);
      } else if (WRITE_BRANCH_TOOLS.has(lower)) {
        for (const p of paths) modifiedSet.add(p);
      }
    }
  }
  return {
    readFiles: [...readSet].sort(),
    modifiedFiles: [...modifiedSet].sort(),
  };
}

/** Validate a persisted JSONL `tree_entry` payload. Returns null if malformed. */
export function readSessionTreeEntry(raw: unknown): SessionTreeEntry | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id.length === 0) return null;
  if (raw.parentId !== null && typeof raw.parentId !== 'string') return null;
  const timestamp = typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp) ? raw.timestamp : 0;
  const base: SessionTreeBaseEntry = { id: raw.id, parentId: raw.parentId, timestamp };
  switch (raw.type) {
    case 'message':
      if (!isPlainRecord(raw.message) || typeof raw.message.role !== 'string') return null;
      return { ...base, type: 'message', message: structuredClone(raw.message) as unknown as ConversationMessageSnapshot };
    case 'compaction': {
      if (typeof raw.summary !== 'string' || typeof raw.tokensBefore !== 'number') return null;
      const firstKeptEntryId = typeof raw.firstKeptEntryId === 'string' ? raw.firstKeptEntryId : null;
      const readFiles = readStringArray(raw.readFiles);
      const modifiedFiles = readStringArray(raw.modifiedFiles);
      return {
        ...base,
        type: 'compaction',
        summary: raw.summary,
        firstKeptEntryId,
        tokensBefore: raw.tokensBefore,
        ...(readFiles ? { readFiles } : {}),
        ...(modifiedFiles ? { modifiedFiles } : {}),
      };
    }
    case 'branch_summary': {
      if (typeof raw.fromId !== 'string' || typeof raw.summary !== 'string') return null;
      const readFiles = readStringArray(raw.readFiles);
      const modifiedFiles = readStringArray(raw.modifiedFiles);
      return {
        ...base,
        type: 'branch_summary',
        fromId: raw.fromId,
        summary: raw.summary,
        ...(readFiles ? { readFiles } : {}),
        ...(modifiedFiles ? { modifiedFiles } : {}),
      };
    }
    case 'model_change':
      if (typeof raw.provider !== 'string' || typeof raw.model !== 'string') return null;
      return {
        ...base,
        type: 'model_change',
        provider: raw.provider,
        model: raw.model,
        ...(typeof raw.thinkingLevel === 'string' ? { thinkingLevel: raw.thinkingLevel } : {}),
      };
    case 'route_state':
      if (typeof raw.routerId !== 'string') return null;
      return { ...base, type: 'route_state', routerId: raw.routerId, state: structuredClone(raw.state) };
    case 'codemode_store':
      if (!isPlainRecord(raw.entries)) return null;
      return { ...base, type: 'codemode_store', entries: sanitizeCodemodeStoreEntries(raw.entries) };
    case 'label':
      if (typeof raw.targetId !== 'string' || typeof raw.label !== 'string') return null;
      return { ...base, type: 'label', targetId: raw.targetId, label: raw.label };
    case 'custom':
      if (typeof raw.customType !== 'string') return null;
      return { ...base, type: 'custom', customType: raw.customType, data: structuredClone(raw.data) };
    default:
      return null;
  }
}

function stableMessageKey(message: object): string {
  return JSON.stringify(message, (key, value: unknown) => (key === 'presentation' ? undefined : value));
}

/** Discriminated input union for appending any entry to a SessionTree. */
export type SessionTreeAppendInput =
  | (Omit<SessionTreeMessageEntry, 'id' | 'parentId' | 'timestamp'> & { readonly timestamp?: number | undefined })
  | (Omit<SessionTreeCompactionEntry, 'id' | 'parentId' | 'timestamp'> & { readonly timestamp?: number | undefined })
  | (Omit<SessionTreeBranchSummaryEntry, 'id' | 'parentId' | 'timestamp'> & { readonly timestamp?: number | undefined })
  | (Omit<SessionTreeModelChangeEntry, 'id' | 'parentId' | 'timestamp'> & { readonly timestamp?: number | undefined })
  | (Omit<SessionTreeRouteStateEntry, 'id' | 'parentId' | 'timestamp'> & { readonly timestamp?: number | undefined })
  | (Omit<SessionTreeCodemodeStoreEntry, 'id' | 'parentId' | 'timestamp'> & { readonly timestamp?: number | undefined })
  | (Omit<SessionTreeLabelEntry, 'id' | 'parentId' | 'timestamp'> & { readonly timestamp?: number | undefined })
  | (Omit<SessionTreeCustomEntry, 'id' | 'parentId' | 'timestamp'> & { readonly timestamp?: number | undefined });

/**
 * Append-only parent-linked DAG storing every turn, branch, compaction,
 * branch summary, route state, codemode store snapshot, and durable label.
 *
 * Navigating to an earlier node moves `activeLeafId` without deleting any
 * existing entries; appending new entries forks a sibling path naturally.
 */
export class SessionTree {
  private readonly entries: SessionTreeEntry[] = [];
  private readonly byId = new Map<string, SessionTreeEntry>();
  private readonly childrenByParent = new Map<string | null, string[]>();
  private activeLeafId: string | null = null;

  constructor(initial?: SessionTreeState) {
    if (initial) {
      for (const entry of initial.entries) {
        this.insertExisting(structuredClone(entry));
      }
      if (initial.activeLeafId === null) {
        this.activeLeafId = null;
      } else if (this.byId.has(initial.activeLeafId)) {
        this.activeLeafId = initial.activeLeafId;
      } else {
        let fallbackLeaf: string | null = null;
        for (let i = this.entries.length - 1; i >= 0; i--) {
          if (this.entries[i]!.type !== 'label') {
            fallbackLeaf = this.entries[i]!.id;
            break;
          }
        }
        this.activeLeafId = fallbackLeaf;
      }
    }
  }

  private insertExisting(entry: SessionTreeEntry): void {
    if (this.byId.has(entry.id)) return;
    this.entries.push(entry);
    this.byId.set(entry.id, entry);
    const siblings = this.childrenByParent.get(entry.parentId) ?? [];
    siblings.push(entry.id);
    this.childrenByParent.set(entry.parentId, siblings);
  }

  /** Build a lossless DAG from a v0/v1/v2 linear message list and optional legacy named branch snapshots. */
  static migrateFromV2(
    activeMessages: readonly object[],
    legacyBranches?: { readonly branches: Readonly<Record<string, readonly object[]>>; readonly currentBranch: string },
    baseTimestamp = Date.now(),
  ): SessionTree {
    const tree = new SessionTree();
    const activeIds: string[] = [];
    const activeKeys: string[] = [];
    let parentId: string | null = null;
    for (let i = 0; i < activeMessages.length; i++) {
      const msg = structuredClone(activeMessages[i]!) as ConversationMessageSnapshot;
      const entry = tree.appendAt(parentId, {
        type: 'message',
        message: msg,
        timestamp: baseTimestamp + i,
      });
      activeIds.push(entry.id);
      activeKeys.push(stableMessageKey(msg));
      parentId = entry.id;
    }
    const activeLeaf = parentId;

    if (legacyBranches) {
      let branchOffset = activeMessages.length + 1;
      for (const [branchName, branchMessages] of Object.entries(legacyBranches.branches)) {
        if (branchName === legacyBranches.currentBranch) continue;
        let common = 0;
        while (
          common < activeKeys.length
          && common < branchMessages.length
          && activeKeys[common] === stableMessageKey(branchMessages[common]!)
        ) {
          common++;
        }
        let branchParent: string | null = common > 0 ? activeIds[common - 1]! : null;
        for (let i = common; i < branchMessages.length; i++) {
          const msg = structuredClone(branchMessages[i]!) as ConversationMessageSnapshot;
          const entry = tree.appendAt(branchParent, {
            type: 'message',
            message: msg,
            timestamp: baseTimestamp + branchOffset++,
          });
          branchParent = entry.id;
        }
        if (branchParent !== null) {
          tree.appendAt(branchParent, {
            type: 'label',
            targetId: branchParent,
            label: branchName,
            timestamp: baseTimestamp + branchOffset++,
          });
        }
      }
    }

    tree.activeLeafId = activeLeaf;
    return tree;
  }

  private appendAt(
    parentId: string | null,
    input: SessionTreeAppendInput,
  ): SessionTreeEntry {
    const normalizedInput = input.type === 'codemode_store'
      ? { ...input, entries: sanitizeCodemodeStoreEntries(input.entries) }
      : input;
    const entry = {
      ...normalizedInput,
      id: makeEntryId(),
      parentId,
      timestamp: input.timestamp ?? Date.now(),
    } as SessionTreeEntry;
    this.insertExisting(entry);
    return entry;
  }

  /** Append a new entry under the current `activeLeafId` and advance `activeLeafId` (except labels, which stay attached without moving the message leaf). */
  append(input: SessionTreeAppendInput): SessionTreeEntry {
    const entry = this.appendAt(this.activeLeafId, input);
    if (input.type !== 'label') {
      this.activeLeafId = entry.id;
    }
    return entry;
  }

  /** Append a message node under the current leaf. */
  appendMessage(message: ConversationMessageSnapshot, timestamp?: number): SessionTreeMessageEntry {
    return this.append({ type: 'message', message: structuredClone(message), ...(timestamp !== undefined ? { timestamp } : {}) }) as SessionTreeMessageEntry;
  }

  /** Record a durable label on `targetId`. Empty string clears the label. Does not shift the active message branch away from `activeLeafId`. */
  setLabel(targetId: string, label: string, timestamp?: number): SessionTreeLabelEntry | null {
    if (!this.byId.has(targetId)) return null;
    const entry = this.appendAt(targetId, {
      type: 'label',
      targetId,
      label: label.trim(),
      ...(timestamp !== undefined ? { timestamp } : {}),
    }) as SessionTreeLabelEntry;
    return entry;
  }

  /** Move the active leaf to `nodeId` (or `null` for an empty root) without deleting any branch. */
  navigateTo(nodeId: string | null): boolean {
    if (nodeId === null) {
      this.activeLeafId = null;
      return true;
    }
    if (!this.byId.has(nodeId)) return false;
    this.activeLeafId = nodeId;
    return true;
  }

  getActiveLeafId(): string | null {
    return this.activeLeafId;
  }

  getEntry(id: string): SessionTreeEntry | undefined {
    return this.byId.get(id);
  }

  size(): number {
    return this.entries.length;
  }

  /** Walk from `leafId` (default: active leaf) back to root, returning root→leaf order. */
  getBranch(leafId: string | null = this.activeLeafId): SessionTreeEntry[] {
    const path: SessionTreeEntry[] = [];
    const seen = new Set<string>();
    let cursor = leafId;
    while (cursor !== null) {
      if (seen.has(cursor)) break;
      seen.add(cursor);
      const entry = this.byId.get(cursor);
      if (!entry) break;
      path.push(entry);
      cursor = entry.parentId;
    }
    path.reverse();
    return path;
  }

  /** Return entries on `fromLeafId` after the lowest common ancestor with `toLeafId`. */
  getAbandonedEntries(fromLeafId: string | null, toLeafId: string | null): SessionTreeEntry[] {
    if (fromLeafId === null || fromLeafId === toLeafId) return [];
    const targetPath = new Set(this.getBranch(toLeafId).map((entry) => entry.id));
    const fromPath = this.getBranch(fromLeafId);
    const abandoned: SessionTreeEntry[] = [];
    for (const entry of fromPath) {
      if (!targetPath.has(entry.id)) abandoned.push(entry);
    }
    return abandoned;
  }

  /**
   * Messages along `leafId` (default: active leaf).
   * When a `compaction` entry appears along the branch, earlier non-system messages
   * are replaced by the compaction summary while later messages (kept tail + new turns)
   * replay verbatim. Pre-compaction nodes remain intact in the DAG for `/tree goto`.
   */
  getMessages(leafId: string | null = this.activeLeafId): ConversationMessageSnapshot[] {
    const branch = this.getBranch(leafId);
    let lastCompactionIdx = -1;
    for (let i = 0; i < branch.length; i++) {
      if (branch[i]?.type === 'compaction') lastCompactionIdx = i;
    }
    const out: ConversationMessageSnapshot[] = [];
    const pushProjected = (index: number, skipSystem: boolean): void => {
      const entry = branch[index]!;
      if (entry.type === 'message') {
        if (skipSystem && entry.message.role === 'system') return;
        out.push(structuredClone(entry.message));
        return;
      }
      if (entry.type === 'branch_summary') {
        // Backward compatibility: older v3 JSONL files appended a duplicate `message`
        // with `branchSummary: true` immediately after `branch_summary`. Skip synthetic
        // projection when that following message is already present.
        const next = branch[index + 1];
        if (next?.type === 'message' && next.message.role === 'user' && next.message.branchSummary === true) {
          return;
        }
        out.push({
          role: 'user',
          content: `[Branch summary from earlier path]\n${entry.summary}`,
          branchSummary: true,
        });
      }
    };

    if (lastCompactionIdx !== -1) {
      // Preserve any system messages recorded before compaction
      for (let i = 0; i < lastCompactionIdx; i++) {
        const entry = branch[i]!;
        if (entry.type === 'message' && entry.message.role === 'system') {
          out.push(structuredClone(entry.message));
        }
      }
      const comp = branch[lastCompactionIdx]!;
      if (comp.type === 'compaction') {
        out.push({ role: 'user', content: comp.summary });
        if (comp.firstKeptEntryId !== null) {
          const firstKeptIdx = branch.findIndex((e) => e.id === comp.firstKeptEntryId);
          if (firstKeptIdx >= 0 && firstKeptIdx < lastCompactionIdx) {
            let skipLegacyDuplicate = false;
            if (comp.firstKeptEntryId === comp.parentId && firstKeptIdx === lastCompactionIdx - 1) {
              const projectedEntryKey = (entry: SessionTreeEntry): string | null => {
                if (entry.type === 'message') {
                  return entry.message.role === 'system' ? null : stableMessageKey(entry.message);
                }
                if (entry.type === 'branch_summary') {
                  return stableMessageKey({
                    role: 'user',
                    content: `[Branch summary from earlier path]\n${entry.summary}`,
                    branchSummary: true,
                  });
                }
                return null;
              };
              const firstKeptKey = projectedEntryKey(branch[firstKeptIdx]!);
              if (firstKeptKey !== null) {
                for (let i = lastCompactionIdx + 1; i < branch.length; i++) {
                  if (projectedEntryKey(branch[i]!) === firstKeptKey) {
                    skipLegacyDuplicate = true;
                    break;
                  }
                }
              }
            }
            if (!skipLegacyDuplicate) {
              for (let i = firstKeptIdx; i < lastCompactionIdx; i++) {
                pushProjected(i, true);
              }
            }
          }
        }
      }
      for (let i = lastCompactionIdx + 1; i < branch.length; i++) {
        pushProjected(i, false);
      }
      return out;
    }
    for (let i = 0; i < branch.length; i++) {
      pushProjected(i, false);
    }
    return out;
  }

  /** Replay all `codemode_store` entries on the active branch (isolated per branch). */
  getActiveCodemodeStore(leafId: string | null = this.activeLeafId): Record<string, unknown> {
    const store = Object.create(null) as Record<string, unknown>;
    for (const entry of this.getBranch(leafId)) {
      if (entry.type !== 'codemode_store') continue;
      for (const key of Object.keys(entry.entries)) {
        if (!Object.hasOwn(entry.entries, key) || DANGEROUS_CODEMODE_STORE_KEYS.has(key)) continue;
        const value = entry.entries[key];
        if (value === undefined || value === null) delete store[key];
        else store[key] = structuredClone(value);
      }
    }
    return store;
  }

  /** Latest `route_state` for `routerId` on the active branch (isolated per branch). */
  getActiveRouteState(routerId: string, leafId: string | null = this.activeLeafId): unknown {
    let state: unknown = undefined;
    for (const entry of this.getBranch(leafId)) {
      if (entry.type === 'route_state' && entry.routerId === routerId) {
        state = structuredClone(entry.state);
      }
    }
    return state;
  }

  /** Latest non-empty durable label for each labeled entry ID. */
  listLabels(): SessionTreeLabelInfo[] {
    const latest = new Map<string, SessionTreeLabelInfo>();
    for (const entry of this.entries) {
      if (entry.type !== 'label') continue;
      if (entry.label.length === 0) latest.delete(entry.targetId);
      else latest.set(entry.targetId, { targetId: entry.targetId, label: entry.label, timestamp: entry.timestamp });
    }
    return [...latest.values()];
  }

  getLabel(targetId: string): string | undefined {
    let found: string | undefined;
    for (const entry of this.entries) {
      if (entry.type === 'label' && entry.targetId === targetId) {
        found = entry.label.length > 0 ? entry.label : undefined;
      }
    }
    return found;
  }

  /** Depth-first tree view suitable for TUI `/tree` and WebUI branch maps (omits standalone label metadata nodes). */
  getTreeView(): SessionTreeViewNode[] {
    const activePathIds = new Set(this.getBranch(this.activeLeafId).map((e) => e.id));
    const labels = new Map(this.listLabels().map((item) => [item.targetId, item.label]));
    const nodes: SessionTreeViewNode[] = [];
    const visited = new Set<string>();

    const countVisibleChildren = (parentId: string): number => {
      let count = 0;
      const stack = [...(this.childrenByParent.get(parentId) ?? [])];
      const seen = new Set<string>();
      while (stack.length > 0) {
        const cid = stack.pop()!;
        if (seen.has(cid)) continue;
        seen.add(cid);
        const child = this.byId.get(cid);
        if (!child) continue;
        if (child.type === 'label') {
          for (const grandId of this.childrenByParent.get(cid) ?? []) {
            stack.push(grandId);
          }
        } else {
          count++;
        }
      }
      return count;
    };

    const visitEntry = (entry: SessionTreeEntry, depth: number): void => {
      if (visited.has(entry.id)) return;
      visited.add(entry.id);
      if (entry.type === 'label') {
        // Legacy label nodes that inadvertently acquired children must not drop their descendants:
        // transparently recurse into their children at the same depth.
        walk(entry.id, depth);
        return;
      }
      const label = labels.get(entry.id);
      nodes.push({
        id: entry.id,
        parentId: entry.parentId,
        depth,
        type: entry.type,
        ...(entry.type === 'message' ? { role: entry.message.role } : {}),
        preview: entryPreview(entry),
        ...(label !== undefined ? { label } : {}),
        isOnActivePath: activePathIds.has(entry.id),
        isActiveLeaf: entry.id === this.activeLeafId,
        childCount: countVisibleChildren(entry.id),
        timestamp: entry.timestamp,
      });
      walk(entry.id, depth + 1);
    };

    const walk = (parentId: string | null, depth: number): void => {
      const childIds = this.childrenByParent.get(parentId) ?? [];
      for (const id of childIds) {
        if (visited.has(id)) continue;
        const entry = this.byId.get(id);
        if (!entry) continue;
        visitEntry(entry, depth);
      }
    };

    walk(null, 0);

    // Malformed-line recovery: emit any orphaned entries whose parentId is missing from the tree
    // at depth 0 so recovered branches are never silently hidden.
    for (const entry of this.entries) {
      if (visited.has(entry.id)) continue;
      if (entry.parentId !== null && !this.byId.has(entry.parentId)) {
        visitEntry(entry, 0);
      }
    }
    // Defensive pass for any remaining unvisited entries (e.g. a broken cycle in corrupted logs).
    for (const entry of this.entries) {
      if (visited.has(entry.id)) continue;
      visitEntry(entry, 0);
    }

    return nodes;
  }

  toState(): SessionTreeState {
    return {
      entries: structuredClone(this.entries),
      activeLeafId: this.activeLeafId,
    };
  }
}
