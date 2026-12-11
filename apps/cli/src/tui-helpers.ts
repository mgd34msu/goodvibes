import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace, runContained } from '@goodvibes/sandbox';
import { redactCommandLineForHistory, type SlashCommandDef } from './commands.ts';

export const MAX_HISTORY_ENTRIES = 500;
export const MAX_AT_FILE_TOTAL_BYTES = 400 * 1024;
const MAX_SINGLE_AT_FILE_BYTES = 128 * 1024;

/**
 * Expand `@relative/path` mentions in a TUI prompt by safely reading regular files strictly
 * within `cwd` (up to `maxTotalBytes` cumulative, default 400 KB) and redacting secrets.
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
      const safeAbs = assertWithinWorkspace(cwd, rawRel);
      const rawCandidate = resolve(cwd, rawRel);
      if (!existsSync(rawCandidate) && !existsSync(safeAbs)) continue;
      // Check lstat on the raw un-dereferenced path so in-workspace symlinks are also rejected cleanly
      const rawSt = lstatSync(rawCandidate);
      if (rawSt.isSymbolicLink() || !rawSt.isFile()) {
        warnings.push(`Skipped @${rawRel}: not a regular file`);
        continue;
      }
      if (rawSt.size > MAX_SINGLE_AT_FILE_BYTES) {
        warnings.push(`Skipped @${rawRel}: exceeds ${Math.round(MAX_SINGLE_AT_FILE_BYTES / 1024)} KB single-file limit`);
        continue;
      }
      if (totalBytes + rawSt.size > maxTotalBytes) {
        warnings.push(`Skipped @${rawRel}: exceeds ${Math.round(maxTotalBytes / 1024)} KB total @file budget`);
        continue;
      }
      const rawContent = readFileSync(safeAbs, 'utf8');
      if (rawContent.includes('\u0000')) {
        warnings.push(`Skipped @${rawRel}: binary file`);
        continue;
      }
      totalBytes += rawSt.size;
      attachedFiles.push(rawRel);
      blocks.push(`<file path="${rawRel}">\n${redactLocalText(rawContent)}\n</file>`);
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

/** Load persisted CLI input history (capped at 500 redacted entries). */
export function loadCliHistory(dataDir: string): string[] {
  const histPath = join(dataDir, 'cli-history.json');
  if (!existsSync(histPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(histPath, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(0, MAX_HISTORY_ENTRIES);
  } catch {
    return [];
  }
}

/** Persist redacted CLI input history atomically with 0600 permissions (max 500 entries). */
export function saveCliHistory(
  dataDir: string,
  entries: readonly string[],
  slashMap: ReadonlyMap<string, SlashCommandDef>,
): void {
  const histPath = join(dataDir, 'cli-history.json');
  mkdirSync(dirname(histPath), { recursive: true, mode: 0o700 });
  const sanitized = entries
    .map((line) => redactCommandLineForHistory(line, slashMap))
    .filter((line) => line.trim().length > 0)
    .slice(0, MAX_HISTORY_ENTRIES);
  const tmpPath = `${histPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, histPath);
}

/**
 * Copy text to the local OS clipboard using contained utilities and a 0600 temp file
 * (avoiding Linux `E2BIG` env/argv limits, X11 `xclip` stdout-FD hangs, and Windows POSIX `sh` failures).
 */
export async function copyToClipboard(text: string, cwd: string): Promise<{ readonly ok: boolean; readonly backend: string }> {
  const payload = text.slice(0, 256 * 1024);
  const tmpFile = join(tmpdir(), `gv-clip-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  writeFileSync(tmpFile, payload, { mode: 0o600 });

  try {
    if (process.platform === 'win32') {
      const res = await runContained(
        ['powershell', '-NoProfile', '-NonInteractive', '-Command', 'Get-Content -Raw -LiteralPath $env:GV_CLIP_FILE | Set-Clipboard'],
        { cwd, env: { GV_CLIP_FILE: tmpFile }, timeoutMs: 5_000, useBubblewrap: false },
      ).catch(() => null);
      return res && res.exitCode === 0 ? { ok: true, backend: 'powershell' } : { ok: false, backend: 'none' };
    }

    const candidates: ReadonlyArray<readonly [string, string, string]> =
      process.platform === 'darwin'
        ? [['pbcopy', 'pbcopy', 'pbcopy < "$GV_CLIP_FILE" >/dev/null 2>&1']]
        : [
            ['wl-copy', 'wl-copy', 'wl-copy < "$GV_CLIP_FILE" >/dev/null 2>&1'],
            ['xclip', 'xclip', 'xclip -selection clipboard < "$GV_CLIP_FILE" >/dev/null 2>&1'],
            ['xsel', 'xsel', 'xsel --clipboard --input < "$GV_CLIP_FILE" >/dev/null 2>&1'],
          ];

    for (const [name, bin, shCmd] of candidates) {
      if (!Bun.which(bin)) continue;
      const res = await runContained(['sh', '-c', shCmd], {
        cwd,
        env: { GV_CLIP_FILE: tmpFile },
        timeoutMs: 5_000,
        useBubblewrap: false,
      }).catch(() => null);
      if (res && res.exitCode === 0) {
        return { ok: true, backend: name };
      }
    }
    return { ok: false, backend: 'none' };
  } finally {
    try { rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
  }
}
