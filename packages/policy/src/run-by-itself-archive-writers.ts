/**
 * Archive extraction directory-tree write target extractors for `7z`/`7za`/`7zz` and `cpio`
 * used by `run-by-itself-mutation.ts`.
 */

import { onlyWhenRun } from './command-reasons.ts';
import { matchLongOpt } from './product-reach-paths.ts';
import {
  CPIO_LONG_VALUE_FLAGS,
  CPIO_SAFE_BOOL_LONG_FLAGS,
  CPIO_SAFE_BOOL_SHORT_CHARS,
  CPIO_SHORT_VALUE_CHARS,
} from './shell-ast/option-flag-specs.ts';
import type { ShellWord } from './shell-ast/index.ts';

export interface ArchiveWriteTarget {
  readonly value: string;
  readonly built: boolean;
  readonly isDirTree: boolean;
}

export interface ArchiveWriteExtractionResult {
  readonly targets: readonly ArchiveWriteTarget[];
  readonly dynamicError?: string;
}

export function extractArchiveDirTreeWriteTargets(
  program: string,
  args: readonly string[],
  words: readonly ShellWord[],
  cwd: string,
  isDynamicOption: (rawArg: string, word: ShellWord | undefined, built: boolean) => boolean,
): ArchiveWriteExtractionResult {
  const targets: ArchiveWriteTarget[] = [];

  if (program === '7z' || program === '7za' || program === '7zz') {
    const sub = args[0]?.toLowerCase();
    if (sub === 'l' || sub === 't' || sub === 'i' || sub === 'h') {
      return { targets };
    }
    const isExtract = sub === 'x' || sub === 'e';
    const isCreate = sub === 'a' || sub === 'u' || sub === 'rn';
    let afterDash = false;
    const outDirs: ArchiveWriteTarget[] = [];
    const positionals: ArchiveWriteTarget[] = [];
    for (let i = 1; i < args.length; i += 1) {
      const a = args[i]!;
      const built = Boolean(words[i + 1]?.built);
      if (!afterDash && a === '--') { afterDash = true; continue; }
      if (!afterDash && isDynamicOption(a, words[i + 1], built)) {
        return { targets, dynamicError: onlyWhenRun(a, program) };
      }
      if (!afterDash && a.startsWith('-o')) {
        const dir = a.slice(2);
        if (dir) {
          outDirs.push({ value: dir, built, isDirTree: true });
        } else if (args[i + 1] !== undefined) {
          const nextIdx = ++i;
          outDirs.push({ value: args[nextIdx]!, built: Boolean(words[nextIdx + 1]?.built), isDirTree: true });
        }
        continue;
      }
      if (!afterDash && a.startsWith('-')) continue;
      positionals.push({ value: a, built, isDirTree: false });
    }
    if (isExtract || !isCreate) {
      if (outDirs.length > 0) {
        targets.push(...outDirs);
      } else {
        targets.push({ value: cwd, built: false, isDirTree: true });
      }
    } else if (positionals.length > 0) {
      targets.push({ value: positionals[0]!.value, built: positionals[0]!.built, isDirTree: false });
    }
    return { targets };
  }

  if (program === 'cpio') {
    let isExtract = false;
    let isPassThrough = false;
    let isList = false;
    let isCreate = false;
    const dirs: ArchiveWriteTarget[] = [];
    const outArchives: ArchiveWriteTarget[] = [];
    const positionals: ArchiveWriteTarget[] = [];
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const built = Boolean(words[i + 1]?.built);
      if (!afterDash && a === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && isDynamicOption(a, words[i + 1], built)) {
        return { targets, dynamicError: onlyWhenRun(a, program) };
      }
      if (afterDash || !a.startsWith('-') || a === '-') {
        positionals.push({ value: a, built, isDirTree: true });
        continue;
      }
      if (a.startsWith('--')) {
        if (a === '--extract') { isExtract = true; continue; }
        if (a === '--pass-through') { isPassThrough = true; continue; }
        if (a === '--list') { isList = true; continue; }
        if (a === '--create') { isCreate = true; continue; }
        const dirOpt = matchLongOpt(a, '--directory', 5);
        if (dirOpt !== null) {
          if (dirOpt.hasEq) {
            if (dirOpt.eqValue) dirs.push({ value: dirOpt.eqValue, built, isDirTree: true });
          } else if (args[i + 1] !== undefined) {
            const nextIdx = ++i;
            dirs.push({ value: args[nextIdx]!, built: Boolean(words[nextIdx + 1]?.built), isDirTree: true });
          }
          continue;
        }
        const fileOpt = matchLongOpt(a, '--file', 4);
        if (fileOpt !== null) {
          if (fileOpt.hasEq) {
            if (fileOpt.eqValue) outArchives.push({ value: fileOpt.eqValue, built, isDirTree: false });
          } else if (args[i + 1] !== undefined) {
            const nextIdx = ++i;
            outArchives.push({ value: args[nextIdx]!, built: Boolean(words[nextIdx + 1]?.built), isDirTree: false });
          }
          continue;
        }
        if (!a.includes('=')) {
          if (CPIO_LONG_VALUE_FLAGS.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!CPIO_SAFE_BOOL_LONG_FLAGS.has(a)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      for (let j = 1; j < a.length; j += 1) {
        const ch = a[j]!;
        if (ch === 'i') { isExtract = true; continue; }
        if (ch === 'p') { isPassThrough = true; continue; }
        if (ch === 't') { isList = true; continue; }
        if (ch === 'o') { isCreate = true; continue; }
        if (ch === 'D') {
          const attached = a.slice(j + 1);
          if (attached.length > 0) {
            dirs.push({ value: attached, built, isDirTree: true });
          } else if (args[i + 1] !== undefined) {
            const nextIdx = ++i;
            dirs.push({ value: args[nextIdx]!, built: Boolean(words[nextIdx + 1]?.built), isDirTree: true });
          }
          break;
        }
        if (ch === 'O' || ch === 'F') {
          const attached = a.slice(j + 1);
          if (attached.length > 0) {
            outArchives.push({ value: attached, built, isDirTree: false });
          } else if (args[i + 1] !== undefined) {
            const nextIdx = ++i;
            outArchives.push({ value: args[nextIdx]!, built: Boolean(words[nextIdx + 1]?.built), isDirTree: false });
          }
          break;
        }
        if (CPIO_SHORT_VALUE_CHARS.has(ch)) {
          if (j === a.length - 1 && i + 1 < args.length) i += 1;
          break;
        }
        if (!CPIO_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          if (j === a.length - 1) prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
    if (isPassThrough && positionals.length > 0) {
      targets.push(...positionals);
    }
    if (isExtract && !isList) {
      if (dirs.length > 0) targets.push(...dirs);
      else targets.push({ value: cwd, built: false, isDirTree: true });
    }
    if (isCreate && outArchives.length > 0) {
      targets.push(...outArchives);
    }
  }

  return { targets };
}
