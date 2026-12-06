import { lstatSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../../utils/logger.js';
import { summarizeError } from '../../utils/error-display.js';
import { resolveWritablePath } from '../../utils/path-safety.js';
import { turnWritesNoFile } from '../exec/containment.js';
import type { FeatureFlagReader } from '../../runtime/feature-flags/index.js';
import { isFeatureGateEnabled } from '../../runtime/feature-flags/index.js';

// ─── Constants ─────────────────────────────────────────────────────────────

export const DEFAULT_MAX_CHARS = 50_000;
const OVERFLOW_DIR = '.goodvibes/.overflow';
const OVERFLOW_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

// ─── Retention Policy ───────────────────────────────────────────────────────

/**
 * RetentionPolicyConfig, limits enforced during cleanup for a spill backend.
 *
 * All three limits are applied independently; whichever is most restrictive
 * wins. Prune candidates are deleted oldest-first.
 */
export interface RetentionPolicyConfig {
  /** Maximum age of a spill entry in milliseconds. Default: 7 days. */
  maxAgeMs?: number | undefined;
  /** Maximum number of retained entries. Default: unlimited. */
  maxCount?: number | undefined;
  /** Maximum total size of retained entries in bytes. Default: unlimited. */
  maxSizeBytes?: number | undefined;
}

const DEFAULT_RETENTION: Required<RetentionPolicyConfig> = {
  maxAgeMs: 7 * 24 * 60 * 60 * 1000, // Full outputs can hold secrets a command printed; they do not stay on disk indefinitely.
  maxCount: Infinity,
  maxSizeBytes: Infinity,
};

// ─── Spill Backend Interface ─────────────────────────────────────────────────

/**
 * SpillEntry, a single overflow/spill record as seen by the backend.
 */
export interface SpillEntry {
  /** Stable identifier for this entry (used in refs and cleanup). */
  id: string;
  /** Display-friendly filename or key. */
  filename: string;
  /** Content written to the backend. */
  content: string;
  /** Entry size in bytes (UTF-8 encoded). */
  sizeBytes: number;
  /** Unix timestamp (ms) when the entry was written. */
  createdAt: number;
  /** Backend type that owns this entry. */
  backendType: SpillBackendType;
}

/** Discriminated union of supported backend types. */
export type SpillBackendType = 'file' | 'ledger' | 'diagnostics';

/**
 * SpillBackend, pluggable interface for persisting overflow content.
 *
 * Implementations must be synchronous so they can be called from
 * `OverflowHandler.handle()` without async overhead in the hot path.
 */
export interface SpillBackend {
  /** Backend type discriminant used in overflow references. */
  readonly type: SpillBackendType;
  write(filename: string, content: string): SpillEntry | null;
  read(id: string): string | null;
  cleanup(policy?: RetentionPolicyConfig): void;
  list(): SpillEntry[];
}

// ─── Types ──────────────────────────────────────────────────────────────────

export interface OverflowResult {
  content: string;
  /** Typed ref: `file:path`, `ledger:key`, or `diagnostics:key`. */
  overflowRef?: string | undefined;
  /** Backend type that stored the overflow content. */
  spillBackend?: SpillBackendType | undefined;
}

export interface OverflowOptions {
  maxChars?: number | undefined;
  label?: string | undefined;
}

// ─── File Backend ────────────────────────────────────────────────────────────

/**
 * FileBackend, spills overflow content to `.goodvibes/.overflow/` on disk.
 */
export class FileBackend implements SpillBackend {
  readonly type: SpillBackendType = 'file';
  private readonly baseDir: string;
  private readonly gvDir: string;
  private readonly overflowDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
    this.gvDir = join(baseDir, '.goodvibes');
    this.overflowDir = join(baseDir, OVERFLOW_DIR);
  }

  private isSymlinkPath(candidate: string): boolean {
    try {
      return lstatSync(candidate).isSymbolicLink();
    } catch {
      return false;
    }
  }

  private isSafeOverflowDir(): boolean {
    if (this.isSymlinkPath(this.gvDir) || this.isSymlinkPath(this.overflowDir)) return false;
    try {
      resolveWritablePath(this.overflowDir, this.baseDir);
      return true;
    } catch {
      return false;
    }
  }

  private ensureDir(): boolean {
    try {
      if (!this.isSafeOverflowDir()) return false;
      mkdirSync(this.overflowDir, { recursive: true, mode: 0o700 });
      return this.isSafeOverflowDir();
    } catch {
      return false;
    }
  }

  private _safePath(id: string): string | null {
    if (id.includes('/') || id.includes('\\') || id.includes('\0') || id.includes('..')) return null;
    if (!this.isSafeOverflowDir()) return null;
    const resolved = join(this.overflowDir, id);
    // Prevent path traversal, id must not escape overflowDir
    if (!resolved.startsWith(this.overflowDir + '/') || this.isSymlinkPath(resolved)) return null;
    try {
      return resolveWritablePath(resolved, this.baseDir);
    } catch {
      return null;
    }
  }

  write(filename: string, content: string): SpillEntry | null {
    if (turnWritesNoFile()) return null;
    let target: string | null = null;
    try {
      target = this._safePath(filename);
      if (!target) return null;
      if (!this.ensureDir()) return null;
      target = this._safePath(filename);
      if (!target) return null;
      // Full command output can contain secrets, so only the owner may read it.
      writeFileSync(target, content, { encoding: 'utf-8', mode: 0o600 });
      return {
        id: filename,
        filename,
        content,
        sizeBytes: new TextEncoder().encode(content).length,
        createdAt: Date.now(),
        backendType: 'file',
      };
    } catch (error) {
      logger.warn('OverflowHandler: failed to write spill file', {
        path: target,
        error: summarizeError(error),
      });
      return null;
    }
  }

  read(id: string): string | null {
    const target = this._safePath(id);
    if (!target) return null;
    try {
      return readFileSync(target, 'utf-8');
    } catch (error) {
      logger.warn('OverflowHandler: failed to read spill file', {
        path: target,
        error: summarizeError(error),
      });
      return null;
    }
  }

  cleanup(policy?: RetentionPolicyConfig): void {
    if (turnWritesNoFile() || !this.isSafeOverflowDir()) return;
    const cfg: Required<RetentionPolicyConfig> = { ...DEFAULT_RETENTION, ...policy };
    const now = Date.now();
    let files: string[];
    try {
      files = readdirSync(this.overflowDir);
    } catch (error) {
      // No spill directory yet means nothing to prune.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      logger.warn('OverflowHandler: failed to read overflow directory during cleanup', {
        path: this.overflowDir,
        error: summarizeError(error),
      });
      return;
    }

    interface FE { file: string; path: string; mtimeMs: number; size: number; }
    const entries: FE[] = [];
    for (const file of files) {
      const p = join(this.overflowDir, file);
      if (this.isSymlinkPath(p)) continue;
      try {
        const s = statSync(p);
        entries.push({ file, path: p, mtimeMs: s.mtimeMs, size: s.size });
      } catch (error) {
        logger.warn('OverflowHandler: failed to stat spill file during cleanup', {
          path: p,
          error: summarizeError(error),
        });
      }
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);

    const toDelete = new Set<string>();
    for (const e of entries) { if (now - e.mtimeMs >= cfg.maxAgeMs!) toDelete.add(e.path); }
    const rem = entries.filter((e) => !toDelete.has(e.path));
    if (cfg.maxCount! !== Infinity && rem.length > cfg.maxCount!) {
      const excess = rem.length - cfg.maxCount!;
      for (let i = 0; i < excess; i++) { const r = rem[i]; if (r) toDelete.add(r.path); }
    }
    const ac = entries.filter((e) => !toDelete.has(e.path));
    if (cfg.maxSizeBytes !== Infinity) {
      let total = ac.reduce((s, e) => s + e.size, 0);
      for (const e of ac) { if (total <= cfg.maxSizeBytes!) break; toDelete.add(e.path); total -= e.size; }
    }
    for (const p of toDelete) {
      try {
        unlinkSync(p);
      } catch (error) {
        logger.warn('OverflowHandler: failed to delete spill file', {
          path: p,
          error: summarizeError(error),
        });
      }
    }
  }

  /** Lists all overflow entries. Reads file content eagerly, acceptable for small overflow directories. */
  list(): SpillEntry[] {
    if (!this.isSafeOverflowDir()) return [];
    let files: string[];
    try {
      files = readdirSync(this.overflowDir);
    } catch (error) {
      logger.warn('OverflowHandler: failed to read overflow directory during list', {
        path: this.overflowDir,
        error: summarizeError(error),
      });
      return [];
    }
    const result: SpillEntry[] = [];
    for (const file of files) {
      const p = join(this.overflowDir, file);
      if (this.isSymlinkPath(p)) continue;
      try {
        const s = statSync(p);
        let content = '';
        try {
          content = readFileSync(p, 'utf-8');
        } catch (error) {
          logger.warn('OverflowHandler: failed to read spill file during list', {
            path: p,
            error: summarizeError(error),
          });
        }
        result.push({ id: file, filename: file, content, sizeBytes: s.size, createdAt: s.mtimeMs, backendType: 'file' });
      } catch (error) {
        logger.warn('OverflowHandler: failed to list spill file metadata', {
          path: p,
          error: summarizeError(error),
        });
      }
    }
    return result;
  }
}

// ─── Ledger Backend ──────────────────────────────────────────────────────────

/**
 * LedgerBackend, stores overflow entries in-process (Map).
 * Ephemeral: entries are lost on process exit.
 */
export class LedgerBackend implements SpillBackend {
  readonly type: SpillBackendType = 'ledger';
  private readonly entries: Map<string, SpillEntry> = new Map();

  write(filename: string, content: string): SpillEntry | null {
    const entry: SpillEntry = {
      id: filename, filename, content,
      sizeBytes: new TextEncoder().encode(content).length,
      createdAt: Date.now(),
      backendType: 'ledger',
    };
    this.entries.set(filename, entry);
    return entry;
  }

  read(id: string): string | null { return this.entries.get(id)?.content ?? null; }

  cleanup(policy?: RetentionPolicyConfig): void {
    const cfg: Required<RetentionPolicyConfig> = { ...DEFAULT_RETENTION, ...policy };
    const now = Date.now();
    const sorted = Array.from(this.entries.values()).sort((a, b) => a.createdAt - b.createdAt);
    const toDelete = new Set<string>();
    for (const e of sorted) { if (now - e.createdAt >= cfg.maxAgeMs!) toDelete.add(e.id); }
    const rem = sorted.filter((e) => !toDelete.has(e.id));
    if (cfg.maxCount! !== Infinity && rem.length > cfg.maxCount!) {
      const excess = rem.length - cfg.maxCount!;
      for (let i = 0; i < excess; i++) { const r = rem[i]; if (r) toDelete.add(r.id); }
    }
    const ac = sorted.filter((e) => !toDelete.has(e.id));
    if (cfg.maxSizeBytes !== Infinity) {
      let total = ac.reduce((s, e) => s + e.sizeBytes, 0);
      for (const e of ac) { if (total <= cfg.maxSizeBytes!) break; toDelete.add(e.id); total -= e.sizeBytes; }
    }
    for (const id of toDelete) this.entries.delete(id);
  }

  list(): SpillEntry[] { return Array.from(this.entries.values()); }
}

// ─── Diagnostics Backend ─────────────────────────────────────────────────────

/**
 * DiagnosticsBackend, records overflow events as structured log entries.
 * Does NOT store content; `read()` always returns null.
 */
export class DiagnosticsBackend implements SpillBackend {
  readonly type: SpillBackendType = 'diagnostics';
  private readonly log: Array<{ id: string; filename: string; sizeBytes: number; createdAt: number }> = [];

  write(filename: string, content: string): SpillEntry | null {
    const sizeBytes = new TextEncoder().encode(content).length;
    const createdAt = Date.now();
    this.log.push({ id: filename, filename, sizeBytes, createdAt });
    logger.info(`[overflow:diagnostics] spilled ${sizeBytes} bytes → ${filename}`);
    return { id: filename, filename, content: '', sizeBytes, createdAt, backendType: 'diagnostics' };
  }

  read(_id: string): string | null { return null; }

  cleanup(policy?: RetentionPolicyConfig): void {
    const cfg: Required<RetentionPolicyConfig> = { ...DEFAULT_RETENTION, ...policy };
    const now = Date.now();
    const sorted = [...this.log].sort((a, b) => a.createdAt - b.createdAt);
    const toDelete = new Set<string>();
    for (const e of sorted) { if (now - e.createdAt >= cfg.maxAgeMs!) toDelete.add(e.id); }
    const rem = sorted.filter((e) => !toDelete.has(e.id));
    if (cfg.maxCount! !== Infinity && rem.length > cfg.maxCount!) {
      const excess = rem.length - cfg.maxCount!;
      for (let i = 0; i < excess; i++) { const r = rem[i]; if (r) toDelete.add(r.id); }
    }
    const ac = sorted.filter((e) => !toDelete.has(e.id));
    if (cfg.maxSizeBytes !== Infinity) {
      let total = ac.reduce((s, e) => s + e.sizeBytes, 0);
      for (const e of ac) { if (total <= cfg.maxSizeBytes!) break; toDelete.add(e.id); total -= e.sizeBytes; }
    }
    for (let i = this.log.length - 1; i >= 0; i--) {
      const logEntry = this.log[i];
      if (logEntry && toDelete.has(logEntry.id)) this.log.splice(i, 1);
    }
  }

  list(): SpillEntry[] {
    return this.log.map((e) => ({ ...e, content: '', backendType: 'diagnostics' as SpillBackendType }));
  }
}

// ─── Backend Factory ─────────────────────────────────────────────────────────

/**
 * Create a spill backend by type.
 */
export function createSpillBackend(type: SpillBackendType = 'file', baseDir?: string): SpillBackend {
  switch (type) {
    case 'file':
      if (!baseDir) throw new Error('File spill backend requires an explicit baseDir');
      return new FileBackend(baseDir);
    case 'ledger':      return new LedgerBackend();
    case 'diagnostics': return new DiagnosticsBackend();
    default:
      throw new Error(`Unknown spill backend: ${String(type)}`);
  }
}

// ─── OverflowHandlerConfig ───────────────────────────────────────────────────

export interface OverflowHandlerConfig {
  /**
   * Which backend to use. Defaults to `'file'`.
   */
  spillBackend?: SpillBackendType | undefined;
  /** Base directory for FileBackend. */
  baseDir?: string | undefined;
  /** Retention policy applied during cleanup(). */
  retention?: RetentionPolicyConfig | undefined;
  /** Inject a custom backend directly (takes precedence over spillBackend). */
  backend?: SpillBackend | undefined;
  /** The capability gates control alternate spill backends when supplied by platform runtime services. */
  featureFlags?: FeatureFlagReader | undefined;
}

// ─── Keeping what the caller needs ──────────────────────────────────────────

/** A line that reports a failure, kept from the middle of an overflowing output. */
const ERROR_LINE = /\b(?:error|errors|failed|failure|fatal|exception|panic|traceback|assert(?:ion)?)\b/iu;
/** Share of the budget the error lines from the middle may take; head and tail split the rest. */
const ERROR_LINES_SHARE = 0.25;

/**
 * The start and the end of `content`, and between them the lines that report
 * an error, within `budget` characters, decided by arithmetic (no request).
 * The parts are shown in their original order with a marker where text was
 * left out.
 */
export function keepHeadAndTail(content: string, budget: number): string {
  if (content.length <= budget) return content;
  const count = Math.max(0, Math.floor(budget));
  const errorBudget = Math.floor(count * ERROR_LINES_SHARE);
  const head = Math.ceil((count - errorBudget) / 2);
  const tail = count - errorBudget - head;
  const middle = content.slice(head, content.length - tail);
  const errors: string[] = [];
  let used = 0;
  for (const line of middle.split('\n')) {
    if (!ERROR_LINE.test(line)) continue;
    if (used + line.length + 1 > errorBudget) break;
    errors.push(line);
    used += line.length + 1;
  }
  const kept = errors.length > 0 ? `\n[... middle omitted; lines reporting errors: ...]\n${errors.join('\n')}\n[...]\n` : '\n[... middle omitted ...]\n';
  return content.slice(0, head) + kept + (tail ? content.slice(-tail) : '');
}

// ─── OverflowHandler ────────────────────────────────────────────────────────

/**
 * Handles large tool output by delegating overflow content to a pluggable
 * backend and returning a truncated version with a typed reference URI.
 *
 * Overflow references encode the backend type:
 *   `file:.goodvibes/.overflow/{filename}`
 *   `ledger:{filename}`
 *   `diagnostics:{filename}`
 *
 * What is shown is decided in code with no request: the start, the end and
 * the lines that report an error (`keepHeadAndTail`). The caller pages or
 * searches the saved output for anything else. A backend write failure
 * returns the kept content without a ref.
 */
export class OverflowHandler {
  private readonly backend: SpillBackend;
  private readonly retention: RetentionPolicyConfig;

  constructor(config: OverflowHandlerConfig = {}) {
    const alternateBackendsEnabled = isFeatureGateEnabled(config.featureFlags, 'overflow-spill-backends');
    const backend = alternateBackendsEnabled ? config.backend : undefined;
    const spillBackend = alternateBackendsEnabled ? (config.spillBackend ?? 'file') : 'file';
    if (!backend && spillBackend === 'file' && !config.baseDir) {
      throw new Error('OverflowHandler requires an explicit baseDir when using the file spill backend');
    }
    this.backend = backend ?? createSpillBackend(spillBackend, config.baseDir);
    this.retention = { ...DEFAULT_RETENTION, ...config.retention };
    // Outputs of earlier sessions are pruned when the runtime starts; `handle` repeats it for long sessions.
    if (!(this.backend.type === 'file' && turnWritesNoFile())) {
      this.pruneExpired();
    }
  }

  private lastCleanupAt = 0;

  private pruneExpired(): void {
    this.lastCleanupAt = Date.now();
    try { this.cleanup(); }
    catch (error) { logger.warn('OverflowHandler: cleanup failed', { error: summarizeError(error) }); }
  }

  private sanitizeLabel(label: string): string {
    return label
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40);
  }

  private buildRef(filename: string): string {
    switch (this.backend.type) {
      case 'file':        return `file:${OVERFLOW_DIR}/${filename}`;
      case 'ledger':      return `ledger:${filename}`;
      case 'diagnostics': return `diagnostics:${filename}`;
      default:            return `${this.backend.type}:${filename}`;
    }
  }

  /**
   * Handle potentially large content.
   * Returns unchanged content if within limit.
   * On overflow: delegates to active backend, shows the start, the end and the
   * error lines, and returns a typed ref to the full output.
   */
  async handle(content: string, options: OverflowOptions = {}): Promise<OverflowResult> {
    const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

    if (content.length <= maxChars) {
      return { content };
    }

    const label = this.sanitizeLabel(options.label ?? 'output');
    const filename = `${Date.now()}-${crypto.randomUUID()}-${label}.txt`;

    const readOnlyDiskTurn = this.backend.type === 'file' && turnWritesNoFile();
    if (!readOnlyDiskTurn && Date.now() - this.lastCleanupAt >= OVERFLOW_CLEANUP_INTERVAL_MS) this.pruneExpired();
    let entry: SpillEntry | null;
    if (readOnlyDiskTurn) {
      entry = null;
    } else {
      try {
        entry = this.backend.write(filename, content);
      } catch (err) {
        logger.info(`[overflow] Backend write error: ${summarizeError(err)}`);
        entry = null;
      }
    }

    const kept = keepHeadAndTail(content, maxChars);

    if (!entry) {
      return {
        content: kept + `\n[... truncated at ${maxChars} chars]`,
      };
    }

    const ref = this.buildRef(filename);
    const notice = this.backend.type === 'file'
      ? `Full output: ${ref.replace(/^file:/, '')}`
      : `Spilled to ${this.backend.type} backend (ref: ${ref})`;

    return {
      content: kept + `\n[... truncated. ${notice}]`,
      overflowRef: ref,
      spillBackend: this.backend.type,
    };
  }

  /**
   * Prune entries that violate the retention policy.
   */
  cleanup(policy?: RetentionPolicyConfig): void {
    this.backend.cleanup({ ...this.retention, ...policy });
  }

  /** List current overflow entries from the active backend. */
  list(): SpillEntry[] {
    return this.backend.list();
  }

  /** Return the active backend type. */
  get backendType(): SpillBackendType {
    return this.backend.type;
  }
}

// ─── Operator Cleanup Command ────────────────────────────────────────────────

/**
 * overflowCleanup, operator-facing cleanup command.
 *
 * Prunes overflow entries from the provided overflow handler.
 * Suitable for scripted operator invocations (e.g. CLI, cron).
 */
export function overflowCleanup(handler: OverflowHandler, policy?: RetentionPolicyConfig): { beforeCount: number } {
  const beforeCount = handler.list().length;
  handler.cleanup(policy);
  return { beforeCount };
}
