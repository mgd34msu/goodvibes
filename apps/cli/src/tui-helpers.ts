import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { assertWithinWorkspace } from '@goodvibes/sandbox';
import { redactCommandLineForHistory, type SlashCommandDef } from './commands.ts';
import { readRegularPrivateFile, writePrivateJsonAtomic } from './private-state-file.ts';
import { sanitizeDisplayText, stripAllAnsi } from './tui/ansi-sanitize.ts';
import { copyToClipboard as copyToClipboardUnified, type CopyOutcome } from './tui/selection-clipboard.ts';

export const MAX_HISTORY_ENTRIES = 500;
export const MAX_AT_FILE_TOTAL_BYTES = 400 * 1024;
const MAX_SINGLE_AT_FILE_BYTES = 128 * 1024;
export const UNSAFE_COMPLETION_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const UNSAFE_COMPLETION_CHARS_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g;

/**
 * Safely list workspace `@file` tab-completion candidates inside `cwd`, rejecting
 * (by default) or stripping terminal escape, C0/C1 control, and Unicode BiDi override
 * bytes and sanitizing with `stripAllAnsi(...)` as defense-in-depth.
 */
export function completeAtFileCandidates(
  partial: string,
  cwd: string,
  options?: { readonly rejectUnsafe?: boolean | undefined },
): string[] {
  const rejectUnsafe = options?.rejectUnsafe ?? true;
  try {
    const lastSlash = partial.lastIndexOf('/');
    const dirPart = lastSlash >= 0 ? partial.slice(0, lastSlash) : '';
    const basePart = lastSlash >= 0 ? partial.slice(lastSlash + 1) : partial;
    const scanDir = dirPart ? assertWithinWorkspace(cwd, dirPart) : cwd;
    return readdirSync(scanDir)
      .filter((f) => {
        if (f.startsWith('.') || f === 'node_modules' || !f.startsWith(basePart)) return false;
        if (rejectUnsafe && UNSAFE_COMPLETION_CHARS_RE.test(f)) return false;
        return true;
      })
      .slice(0, 25)
      .map((f) => {
        const fullEntry = join(scanDir, f);
        let isDir = false;
        try { isDir = lstatSync(fullEntry).isDirectory(); } catch { /* ignore */ }
        const sanitizedName = stripAllAnsi(f).replace(UNSAFE_COMPLETION_CHARS_GLOBAL_RE, '');
        if (!sanitizedName) return '';
        return stripAllAnsi(`${dirPart ? `${dirPart}/` : ''}${sanitizedName}${isDir ? '/' : ''}`)
          .replace(UNSAFE_COMPLETION_CHARS_GLOBAL_RE, '');
      })
      .filter((entry) => entry.length > 0 && !UNSAFE_COMPLETION_CHARS_RE.test(entry));
  } catch {
    return [];
  }
}

/**
 * Expand `@relative/path` mentions in a TUI prompt by safely reading regular files strictly
 * within `cwd` (up to `maxTotalBytes` cumulative, default 400 KB).
 */
export function expandAtFileMentions(
  prompt: string,
  cwd: string,
  maxTotalBytes = MAX_AT_FILE_TOTAL_BYTES,
): { readonly expanded: string; readonly attachedFiles: readonly string[]; readonly warnings: readonly string[] } {
  const regex = /(^|\s)@([A-Za-z0-9._/-]+)/g;
  const seen = new Set<string>();
  const attachedFiles: string[] = [];
  const warnings: string[] = [];
  const blocks: string[] = [];
  let totalBytes = 0;

  let match: RegExpExecArray | null;
  while ((match = regex.exec(prompt)) !== null) {
    const rawRel = match[2]!;
    if (seen.has(rawRel)) continue;
    seen.add(rawRel);
    try {
      // First enforce workspace containment (resolving symlinks and preventing .. traversal)
      assertWithinWorkspace(cwd, rawRel);
      const rawCandidate = resolve(cwd, rawRel);
      const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      let fd: number;
      try {
        if (constants.O_NOFOLLOW === undefined) {
          const preSt = lstatSync(rawCandidate);
          if (preSt.isSymbolicLink() || !preSt.isFile()) {
            warnings.push(`Skipped @${rawRel}: not a regular file`);
            continue;
          }
        }
        fd = openSync(rawCandidate, openFlags);
      } catch (openErr) {
        const code = (openErr as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue;
        if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENXIO') {
          warnings.push(`Skipped @${rawRel}: not a regular file`);
          continue;
        }
        throw openErr;
      }
      let rawBuf: Buffer;
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) {
          warnings.push(`Skipped @${rawRel}: not a regular file`);
          continue;
        }
        if (st.size > MAX_SINGLE_AT_FILE_BYTES) {
          warnings.push(`Skipped @${rawRel}: exceeds ${Math.round(MAX_SINGLE_AT_FILE_BYTES / 1024)} KB single-file limit`);
          continue;
        }
        const remainingBudget = maxTotalBytes - totalBytes;
        if (st.size > remainingBudget) {
          warnings.push(`Skipped @${rawRel}: exceeds ${Math.round(maxTotalBytes / 1024)} KB total @file budget`);
          continue;
        }
        const hardLimit = Math.min(MAX_SINGLE_AT_FILE_BYTES, remainingBudget);
        const chunks: Buffer[] = [];
        const chunkBuf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, hardLimit + 1)));
        let readTotal = 0;
        let overflowReason: 'single' | 'total' | null = null;
        while (true) {
          const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
          if (n <= 0) break;
          readTotal += n;
          if (readTotal > MAX_SINGLE_AT_FILE_BYTES) {
            overflowReason = 'single';
            break;
          }
          if (readTotal > remainingBudget) {
            overflowReason = 'total';
            break;
          }
          chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
        }
        if (overflowReason === 'single') {
          warnings.push(`Skipped @${rawRel}: exceeds ${Math.round(MAX_SINGLE_AT_FILE_BYTES / 1024)} KB single-file limit`);
          continue;
        }
        if (overflowReason === 'total') {
          warnings.push(`Skipped @${rawRel}: exceeds ${Math.round(maxTotalBytes / 1024)} KB total @file budget`);
          continue;
        }
        rawBuf = Buffer.concat(chunks, readTotal);
      } finally {
        closeSync(fd);
      }
      if (rawBuf.includes(0)) {
        warnings.push(`Skipped @${rawRel}: binary file`);
        continue;
      }
      const rawContent = rawBuf.toString('utf8');
      if (rawContent.includes('\u0000')) {
        warnings.push(`Skipped @${rawRel}: binary file`);
        continue;
      }
      totalBytes += rawBuf.byteLength;
      attachedFiles.push(rawRel);
      const safePathAttr = rawRel
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      const safeBody = rawContent.replace(/<\/file>/gi, '<\\/file>');
      blocks.push(`<file path="${safePathAttr}">\n${safeBody}\n</file>`);
    } catch {
      warnings.push(`Blocked @${rawRel}: outside workspace root`);
    }
  }

  if (blocks.length === 0) {
    return { expanded: prompt, attachedFiles, warnings };
  }
  return {
    expanded: `${prompt}\n\n${blocks.join('\n\n')}`,
    attachedFiles,
    warnings,
  };
}

export const attachedFilesNotice = (files: readonly string[]): string =>
  `[attached ${files.map((f) => `@${sanitizeDisplayText(f)}`).join(', ')}]`;

/** What was typed in a message as it was sent, without the output of `!` commands before it and the attached files after it. */
export function readSentPrompt(content: string): { readonly text: string; readonly attachedFiles: readonly string[] } {
  const typed = content.replace(/^(?:<shell_context command="[^"]*" exitCode="[^"]*">\n[\s\S]*?\n<\/shell_context>\n\n)+/, '');
  const filesAt = typed.endsWith('\n</file>') ? typed.search(/\n\n<file path="[^"\n]*">\n/) : -1;
  if (filesAt < 0) return { text: typed, attachedFiles: [] };
  const attachedFiles = [...typed.slice(filesAt).matchAll(/(?:^|<\/file>)\n\n<file path="([^"\n]*)">\n/g)].map((m) =>
    m[1]!.replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  return { text: typed.slice(0, filesAt), attachedFiles };
}

/** Load persisted CLI input history (capped at 500 entries), the newest first. */
export function loadCliHistory(dataDir: string): string[] {
  const histPath = join(dataDir, 'cli-history.json');
  const raw = readRegularPrivateFile(histPath);
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(0, MAX_HISTORY_ENTRIES);
  } catch {
    return [];
  }
}

/**
 * Persist what was typed in this run (the newest first, commands without their secrets) before what is in the CLI input history
 * already, also from other windows: atomically, with 0600 permissions, max 500 entries.
 */
export function saveCliHistory(
  dataDir: string,
  typed: readonly string[],
  slashMap: ReadonlyMap<string, SlashCommandDef>,
): void {
  const histPath = join(dataDir, 'cli-history.json');
  const entries = typed
    .map((line) => redactCommandLineForHistory(line, slashMap))
    .filter((line) => line.trim().length > 0)
    .concat(loadCliHistory(dataDir))
    .slice(0, MAX_HISTORY_ENTRIES);
  writePrivateJsonAtomic(histPath, `${JSON.stringify(entries, null, 2)}\n`, 'cli history');
}

/**
 * What is typed in one chat window. It is written down right after it was sent: windows that are closed at the same moment would
 * leave out each other's lines, and one that is ended by force would write nothing.
 */
export class TypedHistory {
  private readonly unsaved: string[] = [];

  constructor(
    /** All prompts, the newest first. */
    private readonly lines: string[],
    private readonly dataDir: string,
    private readonly slashMap: ReadonlyMap<string, SlashCommandDef>,
  ) {}

  add(typed: string): void {
    const line = redactCommandLineForHistory(typed, this.slashMap);
    if (!line.trim()) return;
    this.unsaved.unshift(line);
    this.lines.unshift(line);
    if (this.lines.length > MAX_HISTORY_ENTRIES) this.lines.length = MAX_HISTORY_ENTRIES;
    setImmediate(() => this.save());
  }

  save(): void {
    if (this.unsaved.length === 0) return;
    try {
      saveCliHistory(this.dataDir, this.unsaved, this.slashMap);
      this.unsaved.length = 0;
    } catch {
      // Tried again with the next one, and when the window closes.
    }
  }
}

/**
 * Unified clipboard copy delegating to `selection-clipboard.ts` (native OS utilities
 * with SSH-aware OSC 52 fallback and zero `sh -c` shell spawning).
 */
export async function copyToClipboard(
  text: string,
  cwd: string,
  options?: { readonly writeTerminal?: ((seq: string) => void) | undefined },
): Promise<{ readonly ok: boolean; readonly outcome: CopyOutcome; readonly backend: string }> {
  const writeTerminal = options?.writeTerminal ?? (process.stdout.isTTY ? (seq: string) => { process.stdout.write(seq); } : undefined);
  const outcome = await copyToClipboardUnified(text, { cwd, writeTerminal });
  return {
    ok: outcome !== 'failed',
    outcome,
    backend: outcome === 'copied' ? 'native' : outcome === 'sent' ? 'osc52' : 'none',
  };
}
