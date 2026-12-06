import { isValidProcessOrigin } from '../control-plane/origin-liveness.js';
import { isGatePresetName } from '../gate/presets.js';
import { HOSTED_HARNESS_SELECTION_IDS } from '../harnesses/index.js';
import { StoreWriteQueue } from '../state/store-write-queue.js';
import { writeJsonFileAtomic } from '../utils/atomic-json-store.js';
/**
 * store.ts, durable state for hosted sessions.
 *
 * A hosted session that is allowed to survive a client's departure must also
 * survive the daemon restarting, or "survive-detach" means "survives until the
 * next update swaps the binary". So the record and its conversation are written
 * to disk, and the platform's standing treatment for anything persisted applies
 * in full:
 *
 *  - BOUNDS. At most `maxSessions` session files, and at most
 *    `maxMessagesPerSession` messages kept per file (the TAIL is kept: a
 *    conversation's recent turns are what a reattach needs). A session's file
 *    cannot grow without limit, and the directory cannot either.
 *  - CONTENT VALIDATION. Every file is validated on load against the shape the
 *    engine can actually rebuild from. A file whose content fails (not JSON, or
 *    not a shape the engine can rebuild) is not silently dropped and not
 *    half-restored: it is counted, named in the restore report, and moved aside
 *    with a `.rejected` suffix so it can be inspected rather than lost. A file
 *    that could not be read at all (an I/O error) says nothing about its
 *    content: it is named in the report as unread, left in place, and read
 *    again on the next start.
 *  - SWEEP. Terminated sessions are retired once they are older than
 *    `terminatedRetentionMs`; the sweep runs at init and on a timer.
 *  - DISCLOSURE. `load()` returns exactly what happened, restored, rejected,
 *    swept, and truncated counts, so the manager can state it rather than the
 *    numbers living only in a log line nobody reads.
 *
 * Writes are atomic (tmp file + rename), so a crash mid-write leaves the
 * previous good file rather than a truncated one.
 */

import { promises as fs } from 'node:fs';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type { HostedSessionRecord } from './types.js';

/**
 * The envelope version written now. Version 2 adds the record's
 * `contractIds`; a version 1 file loads with an empty list.
 */
export const CURRENT_HOSTED_SESSION_VERSION = 2;

/** The on-disk envelope. `version` is checked, not assumed. */
export interface PersistedHostedSession {
  readonly version: typeof CURRENT_HOSTED_SESSION_VERSION;
  readonly record: HostedSessionRecord;
  /** `ConversationManager.toJSON()`, replayed through `fromJSON` on restore. */
  readonly conversation: unknown;
  /**
   * The principals that identified themselves on the session (attachments.ts).
   * Kept beside the record, not on it, so no session listing shows them.
   */
  readonly owners?: readonly string[] | undefined;
  /**
   * The session's execution mode was chosen for it rather than copied from the
   * saved setting; kept beside the record so a restart keeps it the owner's choice.
   */
  readonly permissionModeChosen?: true | undefined;
}

/** Bounds and retention, all configurable. */
export interface HostedSessionStoreLimits {
  /** Hard cap on persisted session files. Oldest terminated go first, then oldest idle. */
  readonly maxSessions: number;
  /** Hard cap on messages persisted per session; the tail is kept. */
  readonly maxMessagesPerSession: number;
  /** How long a terminated session's record is kept before it is retired. */
  readonly terminatedRetentionMs: number;
}

/** What a load pass actually did, the disclosure half of the doctrine. */
export interface HostedSessionLoadReport {
  readonly restored: readonly PersistedHostedSession[];
  /** Files that failed validation, by filename, with the reason. */
  readonly rejected: readonly { readonly file: string; readonly reason: string }[];
  /** Files that could not be read this time (an I/O error), left in place and read again on the next start. */
  readonly unread: readonly { readonly file: string; readonly reason: string }[];
  /** Sessions retired by the retention sweep, by id. */
  readonly swept: readonly string[];
  /** Sessions dropped because the directory was over `maxSessions`, by id. */
  readonly evicted: readonly string[];
  /**
   * The evicted sessions that were still live on disk, each stamped terminated
   * with the reason `evicted`, so the engine can announce how they ended.
   */
  readonly evictedLive?: readonly HostedSessionRecord[] | undefined;
}

const SESSION_FILE_SUFFIX = '.json';
const REJECTED_SUFFIX = '.rejected';
/** Ids are file names; anything that could escape the directory is refused. */
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate one loaded file against the shape the engine can rebuild from.
 * Returns the reason it is unusable, or null when it is usable.
 */
export function describeInvalidPersistedHostedSession(value: unknown): string | null {
  if (!isRecordObject(value)) return 'not a JSON object';
  const version = value['version'];
  if (version !== 1 && version !== CURRENT_HOSTED_SESSION_VERSION) return `unsupported version ${String(version)}`;
  const record = value['record'];
  if (!isRecordObject(record)) return 'missing the session record';
  if (version === CURRENT_HOSTED_SESSION_VERSION) {
    const contractIds = record['contractIds'];
    if (!Array.isArray(contractIds) || !contractIds.every((id) => typeof id === 'string')) return 'the contract id list is missing or not a list of ids';
  }
  const owners = value['owners'];
  if (owners !== undefined && (!Array.isArray(owners) || !owners.every((owner) => typeof owner === 'string'))) return 'the owner list is not a list of principal ids';
  if (value['permissionModeChosen'] !== undefined && value['permissionModeChosen'] !== true) return 'invalid execution mode choice marker';
  if (record['permissionMode'] !== undefined && (typeof record['permissionMode'] !== 'string' || !isGatePresetName(record['permissionMode']))) return 'invalid session execution mode';
  if (
    record['harness'] !== undefined
    && (typeof record['harness'] !== 'string' || !(HOSTED_HARNESS_SELECTION_IDS as readonly string[]).includes(record['harness']))
  ) {
    return 'invalid session harness selection';
  }
  if (record['nativeConversation'] !== undefined && record['nativeConversation'] !== true) return 'invalid native conversation classification';
  if (record['clientOrigin'] !== undefined && !isValidProcessOrigin(record['clientOrigin'])) return 'invalid client origin provenance';
  const id = record['id'];
  if (typeof id !== 'string' || !SAFE_ID.test(id)) return 'the session id is missing or not a safe file name';
  if (typeof record['workspaceRoot'] !== 'string' || record['workspaceRoot'].length === 0) {
    return 'the workspace root is missing';
  }
  const status = record['status'];
  if (status !== 'idle' && status !== 'running' && status !== 'terminated') {
    return `unknown session status ${String(status)}`;
  }
  if (typeof record['createdAt'] !== 'number' || typeof record['updatedAt'] !== 'number') {
    return 'the record has no usable timestamps';
  }
  if (typeof record['title'] !== 'string') return 'the session title is missing or not text';
  const detachPolicy = record['detachPolicy'];
  if (detachPolicy !== null && detachPolicy !== 'kill' && detachPolicy !== 'survive') return 'the detach policy is missing or unknown';
  const attached = record['attachedClients'];
  if (!Array.isArray(attached) || !attached.every((client) => typeof client === 'string')) return 'the attached client list is missing or not a list of ids';
  if (!Number.isFinite(record['turnCount']) || !Number.isFinite(record['messageCount'])) return 'the turn or message count is missing or not a number';
  return null;
}

/**
 * A validated envelope at the current version: a version 1 record, written
 * before sessions carried contracts, gets an empty contract list.
 */
export function upgradePersistedHostedSession(value: Record<string, unknown>): PersistedHostedSession {
  const envelope = value as unknown as { readonly version: number; readonly record: HostedSessionRecord; readonly conversation: unknown };
  if (envelope.version === CURRENT_HOSTED_SESSION_VERSION) return envelope as PersistedHostedSession;
  return { version: CURRENT_HOSTED_SESSION_VERSION, record: { ...envelope.record, contractIds: [] }, conversation: envelope.conversation };
}

/** Keep the last `max` entries of a message array. Returns the kept slice. */
export function boundMessages(messages: readonly unknown[], max: number): readonly unknown[] {
  if (max <= 0 || messages.length <= max) return messages;
  return messages.slice(messages.length - max);
}

/**
 * The disk store. One directory, one file per session, atomic writes.
 */
export class HostedSessionStore {
  private readonly writes = new StoreWriteQueue();
  constructor(
    private readonly directory: string,
    private readonly limits: HostedSessionStoreLimits,
  ) {}

  /** The directory this store owns, for status reporting. */
  path(): string {
    return this.directory;
  }

  private ensureDir(): void {
    mkdirSync(this.directory, { recursive: true });
  }

  private fileFor(sessionId: string): string {
    return join(this.directory, `${sessionId}${SESSION_FILE_SUFFIX}`);
  }

  /**
   * Load every persisted session, sweeping retired ones and rejecting
   * unusable files. Never throws: an unreadable directory is an empty load
   * with the reason logged.
   */
  async load(now: number = Date.now()): Promise<HostedSessionLoadReport> {
    const restored: PersistedHostedSession[] = [];
    const rejected: { file: string; reason: string }[] = [];
    const unread: { file: string; reason: string }[] = [];
    const swept: string[] = [];
    const evicted: string[] = [];
    let entries: string[];
    try {
      this.ensureDir();
      entries = (await fs.readdir(this.directory)).filter((name) => name.endsWith(SESSION_FILE_SUFFIX));
    } catch (error) {
      logger.warn('[hosted-sessions] the session directory could not be read; starting with none', {
        directory: this.directory,
        error: summarizeError(error),
      });
      return { restored, rejected, unread, swept, evicted };
    }

    for (const file of entries) {
      const full = join(this.directory, file);
      let text: string;
      try {
        text = await fs.readFile(full, 'utf-8');
      } catch (error) {
        // An I/O failure says nothing about the file's content: it stays where it is.
        const reason = `could not be read now; left in place and tried again on the next start: ${summarizeError(error)}`;
        unread.push({ file, reason });
        logger.warn('[hosted-sessions] a session file could not be read now; left in place and tried again on the next start', {
          file: full,
          error: summarizeError(error),
        });
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch (error) {
        rejected.push({ file, reason: `not valid JSON: ${summarizeError(error)}` });
        await this.setAside(full);
        continue;
      }
      const problem = describeInvalidPersistedHostedSession(parsed);
      if (problem) {
        rejected.push({ file, reason: problem });
        await this.setAside(full);
        continue;
      }
      const session = upgradePersistedHostedSession(parsed as Record<string, unknown>);
      if (this.isRetired(session.record, now)) {
        swept.push(session.record.id);
        await this.delete(session.record.id);
        continue;
      }
      restored.push(session);
    }

    // Bound the directory. Terminated sessions go first (they are history),
    // then the least recently updated, never a session that is still live in
    // this process, because load runs before any session is composed.
    // A cap below one is a misconfiguration, never "keep none": it must not delete every persisted session.
    const cap = this.limits.maxSessions;
    if (cap >= 1 && restored.length > cap) {
      const ordered = [...restored].sort((a, b) => rankForEviction(a.record) - rankForEviction(b.record));
      const overflow = ordered.slice(0, ordered.length - Math.floor(cap));
      const evictedLive: HostedSessionRecord[] = [];
      for (const session of overflow) {
        evicted.push(session.record.id);
        if (session.record.status !== 'terminated') {
          evictedLive.push({ ...session.record, status: 'terminated', attachedClients: [], terminatedAt: now, terminatedReason: 'evicted', updatedAt: now });
        }
        await this.delete(session.record.id);
      }
      const dropped = new Set(overflow.map((session) => session.record.id));
      return {
        restored: restored.filter((session) => !dropped.has(session.record.id)),
        rejected,
        unread,
        swept,
        evicted,
        ...(evictedLive.length > 0 ? { evictedLive } : {}),
      };
    }
    return { restored, rejected, unread, swept, evicted };
  }

  /** Whether a terminated record has outlived its retention. */
  private isRetired(record: HostedSessionRecord, now: number): boolean {
    if (record.status !== 'terminated') return false;
    const at = record.terminatedAt ?? record.updatedAt;
    return now - at > this.limits.terminatedRetentionMs;
  }

  /**
   * Move an unusable file aside instead of deleting it. A rejected file the
   * operator can still read is the difference between "the engine told me it
   * dropped one and where it is" and "a session disappeared".
   */
  private async setAside(fullPath: string): Promise<void> {
    try {
      await fs.rename(fullPath, `${fullPath}${REJECTED_SUFFIX}`);
    } catch (error) {
      logger.warn('[hosted-sessions] an unusable session file could not be moved aside', {
        file: fullPath,
        error: summarizeError(error),
      });
    }
  }

  /** Atomically write one session. Bounds the conversation before writing. */
  async save(record: HostedSessionRecord, conversation: unknown, options: { readonly durable?: boolean; readonly owners?: readonly string[] | undefined; readonly permissionModeChosen?: boolean | undefined } = {}): Promise<void> {
    if (!SAFE_ID.test(record.id)) {
      throw new Error(`Refusing to persist hosted session '${record.id}': the id is not a safe file name.`);
    }
    const bounded = this.boundConversation(conversation);
    // `saveError` describes this process's last write, so it is never part of one.
    const stored: HostedSessionRecord = record.saveError === undefined ? record : { ...record, saveError: undefined };
    const payload: PersistedHostedSession = { version: CURRENT_HOSTED_SESSION_VERSION, record: stored, conversation: bounded,
      ...(options.owners === undefined || options.owners.length === 0 ? {} : { owners: [...options.owners] }),
      ...(options.permissionModeChosen === true ? { permissionModeChosen: true as const } : {}) };
    const file = this.fileFor(record.id);
    await this.writes.run(async () => {
      // One synchronous atomic publication avoids a best-effort older save
      // racing over the native turn's strict final transcript.
      this.ensureDir();
      writeJsonFileAtomic(file, payload, { durable: options.durable === true, mode: 0o600 });
    });
  }

  /**
   * Apply the per-session message and session-tree bounds to a `ConversationManager.toJSON()`
   * payload. Unknown shapes pass through untouched; tree pruning preserves the active leaf's
   * ancestry chain (reparenting the oldest retained ancestor to `null` when truncated).
   */
  boundConversation(conversation: unknown): unknown {
    if (!isRecordObject(conversation)) return conversation;
    const messages = conversation['messages'];
    const rawTree = conversation['tree'];
    let changed = false;
    let nextMessages = messages;
    if (Array.isArray(messages)) {
      const kept = boundMessages(messages, this.limits.maxMessagesPerSession);
      if (kept.length !== messages.length) {
        nextMessages = kept;
        changed = true;
      }
    }
    let nextTree = rawTree;
    let retainedTreeIds: Set<string> | undefined;
    if (this.limits.maxMessagesPerSession > 0 && isRecordObject(rawTree) && Array.isArray(rawTree['entries'])) {
      const entries = rawTree['entries'] as ReadonlyArray<Record<string, unknown>>;
      const messageEntryCount = entries.filter((e) => isRecordObject(e) && e['type'] === 'message').length;
      const maxTreeEntries = Math.max(this.limits.maxMessagesPerSession * 2, 64);
      if (messageEntryCount > this.limits.maxMessagesPerSession || entries.length > maxTreeEntries) {
        const byId = new Map<string, Record<string, unknown>>();
        for (const entry of entries) {
          if (isRecordObject(entry) && typeof entry['id'] === 'string') {
            byId.set(entry['id'], entry);
          }
        }
        const hasExplicitNullLeaf = rawTree['activeLeafId'] === null;
        const activeLeafId = typeof rawTree['activeLeafId'] === 'string' ? rawTree['activeLeafId'] : null;
        const retainedIds = new Set<string>();
        let keptMessages = 0;
        const activeChain: string[] = [];
        let cursor = activeLeafId;
        const visited = new Set<string>();
        while (cursor && !visited.has(cursor) && activeChain.length < maxTreeEntries) {
          visited.add(cursor);
          const node = byId.get(cursor);
          if (!node) break;
          if (node['type'] === 'message') {
            if (keptMessages >= this.limits.maxMessagesPerSession) break;
            keptMessages++;
          }
          activeChain.push(cursor);
          retainedIds.add(cursor);
          cursor = typeof node['parentId'] === 'string' ? node['parentId'] : null;
        }
        // Fill any remaining budget with the most recent non-label entries first, then labels.
        for (let i = entries.length - 1; i >= 0 && retainedIds.size < maxTreeEntries; i--) {
          const entry = entries[i];
          if (!isRecordObject(entry) || typeof entry['id'] !== 'string') continue;
          if (retainedIds.has(entry['id']) || entry['type'] === 'label') continue;
          if (entry['type'] === 'message') {
            if (keptMessages >= this.limits.maxMessagesPerSession) continue;
            keptMessages++;
          }
          retainedIds.add(entry['id']);
        }
        for (let i = entries.length - 1; i >= 0 && retainedIds.size < maxTreeEntries; i--) {
          const entry = entries[i];
          if (!isRecordObject(entry) || typeof entry['id'] !== 'string') continue;
          if (entry['type'] === 'label' && !retainedIds.has(entry['id'])) {
            retainedIds.add(entry['id']);
          }
        }
        // Iteratively drop label entries whose targetId was pruned (handles chained label -> label).
        let droppedLabel = true;
        while (droppedLabel) {
          droppedLabel = false;
          for (const entry of entries) {
            if (
              isRecordObject(entry)
              && entry['type'] === 'label'
              && typeof entry['id'] === 'string'
              && retainedIds.has(entry['id'])
            ) {
              const targetId = typeof entry['targetId'] === 'string' ? entry['targetId'] : null;
              if (!targetId || !retainedIds.has(targetId)) {
                retainedIds.delete(entry['id']);
                droppedLabel = true;
              }
            }
          }
        }
        retainedTreeIds = retainedIds;
        const pruned = entries
          .filter((entry) => isRecordObject(entry) && typeof entry['id'] === 'string' && retainedIds.has(entry['id']))
          .map((entry) => {
            const parentId = typeof entry['parentId'] === 'string' ? entry['parentId'] : null;
            return parentId !== null && !retainedIds.has(parentId)
              ? { ...entry, parentId: null }
              : entry;
          });
        let nextActiveLeaf: string | null;
        if (hasExplicitNullLeaf) {
          nextActiveLeaf = null;
        } else if (activeLeafId && retainedIds.has(activeLeafId)) {
          nextActiveLeaf = activeLeafId;
        } else {
          // Never select a `label` node as activeLeafId (SessionTree hides children of label nodes).
          let fallbackLeaf: string | null = null;
          for (let i = pruned.length - 1; i >= 0; i--) {
            const cand = pruned[i];
            if (cand && cand['type'] !== 'label' && typeof cand['id'] === 'string') {
              fallbackLeaf = cand['id'];
              break;
            }
          }
          nextActiveLeaf = fallbackLeaf;
        }
        nextTree = { ...rawTree, activeLeafId: nextActiveLeaf, entries: pruned };
        changed = true;
      }
    }
    let nextBranches = conversation['branches'];
    if (this.limits.maxMessagesPerSession > 0 && isRecordObject(nextBranches)) {
      const prunedBranches: Record<string, unknown> = {};
      let branchChanged = false;
      for (const [name, branchVal] of Object.entries(nextBranches)) {
        if (Array.isArray(branchVal)) {
          const boundedBranch = boundMessages(branchVal, this.limits.maxMessagesPerSession);
          if (boundedBranch.length !== branchVal.length) branchChanged = true;
          prunedBranches[name] = boundedBranch;
        } else if (isRecordObject(branchVal) && Array.isArray(branchVal['messages'])) {
          const boundedBranch = boundMessages(branchVal['messages'], this.limits.maxMessagesPerSession);
          if (boundedBranch.length !== branchVal['messages'].length) {
            branchChanged = true;
            prunedBranches[name] = { ...branchVal, messages: boundedBranch };
          } else {
            prunedBranches[name] = branchVal;
          }
        } else if (retainedTreeIds && typeof branchVal === 'string' && !retainedTreeIds.has(branchVal)) {
          branchChanged = true;
        } else {
          prunedBranches[name] = branchVal;
        }
      }
      if (branchChanged) {
        nextBranches = prunedBranches;
        changed = true;
      }
    }
    if (!changed) return conversation;
    return {
      ...conversation,
      ...(nextMessages !== messages ? { messages: nextMessages } : {}),
      ...(nextTree !== rawTree ? { tree: nextTree } : {}),
      ...(nextBranches !== conversation['branches'] ? { branches: nextBranches } : {}),
    };
  }

  /**
   * The conversation saved for one session, or null when its file is absent
   * or unreadable. Read for an ended session's transcript, which is no longer
   * held in memory.
   */
  async readConversation(sessionId: string): Promise<unknown> {
    if (!SAFE_ID.test(sessionId)) return null;
    try {
      const parsed = JSON.parse(await fs.readFile(this.fileFor(sessionId), 'utf-8')) as unknown;
      return isRecordObject(parsed) ? parsed['conversation'] ?? null : null;
    } catch {
      return null;
    }
  }

  /** Whether a session's file is on disk. A name that is not a plain session id is never present. */
  has(sessionId: string): boolean {
    if (sessionId === '' || sessionId !== basename(sessionId)) return false;
    return existsSync(this.fileFor(sessionId));
  }

  /** Remove one session's file. Absent or invalid id is a no-op. */
  async delete(sessionId: string): Promise<void> {
    if (!SAFE_ID.test(sessionId)) return;
    try {
      await fs.unlink(this.fileFor(sessionId));
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'ENOENT') return;
      logger.warn('[hosted-sessions] removing a session file failed', {
        sessionId,
        error: summarizeError(error),
      });
    }
  }

  /**
   * Retire terminated sessions past their retention. Returns the ids retired,
   * so the caller can drop them from its own map and say so.
   */
  async sweep(records: Iterable<HostedSessionRecord>, now: number = Date.now()): Promise<readonly string[]> {
    const retired: string[] = [];
    for (const record of records) {
      if (!this.isRetired(record, now)) continue;
      retired.push(record.id);
      await this.delete(record.id);
    }
    return retired;
  }
}

/** Lower ranks are evicted first: terminated before live, older before newer. */
function rankForEviction(record: HostedSessionRecord): number {
  const terminatedBias = record.status === 'terminated' ? 0 : 1e15;
  return terminatedBias + record.updatedAt;
}
