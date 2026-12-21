import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ManagedPolicy } from '@goodvibes/policy';
import { parseMarketplaceIndex, type GovernedMarketplaceIndex } from '@goodvibes/tools-core';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

const CATALOG_SEQUENCES_FILENAME = 'catalog-sequences.json';

/** Read a local regular file using `O_NONBLOCK` + `fstat` so FIFOs/pipes/directories never hang the CLI. */
export function readRegularFileBounded(absPath: string, maxBytes: number): string {
  const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(absPath, openFlags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Path "${sanitizeDisplayText(absPath)}" is not a regular file`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File exceeded ${maxBytes} byte limit`);
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`File exceeded ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function readAllFlagValues(
  args: readonly string[],
  name: string,
  valueFlags: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') break;
    if (a === name) {
      const next = args[i + 1];
      if (next !== undefined && next !== '--' && !next.startsWith('-')) {
        out.push(next);
        i += 1;
      }
      continue;
    }
    if (a.startsWith(`${name}=`)) {
      out.push(a.slice(name.length + 1));
      continue;
    }
    if (a.startsWith('-') && !a.includes('=') && valueFlags.has(a)) {
      i += 1;
    }
  }
  return out
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function readStoredCatalogSequencesCli(ecosystemDir: string): Record<string, number> {
  const path = join(ecosystemDir, CATALOG_SEQUENCES_FILENAME);
  if (!existsSync(path)) return {};
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) return {};
    const parsed = JSON.parse(readRegularFileBounded(path, 64 * 1024)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 1) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeStoredCatalogSequencesCli(ecosystemDir: string, sequences: Record<string, number>): void {
  try {
    const dirSt = lstatSync(ecosystemDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory catalog state dir at ${ecosystemDir}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  mkdirSync(ecosystemDir, { recursive: true, mode: 0o700 });
  const postDirSt = lstatSync(ecosystemDir);
  if (postDirSt.isSymbolicLink() || !postDirSt.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory catalog state dir at ${ecosystemDir}`);
  }
  const path = join(ecosystemDir, CATALOG_SEQUENCES_FILENAME);
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new Error(`Refusing to overwrite symlink or directory at ${path}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const tmpPath = join(ecosystemDir, `${CATALOG_SEQUENCES_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(sequences, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { chmodSync(tmpPath, 0o600); } catch { /* ignore on win32 */ }
    renameSync(tmpPath, path);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export type VerifyCliMarketplaceCatalogResult =
  | { readonly ok: true; readonly index: GovernedMarketplaceIndex }
  | { readonly ok: false; readonly error: string; readonly exitCode: number; readonly code: string };

/**
 * Parse and verify a marketplace catalog index for CLI `plugin bundles browse` and `plugin validate --index`,
 * honoring managed policy (`plugins.catalog.requireSigned`, `plugins.catalog.trustedPublisherFingerprints`),
 * CLI `--require-signed` / `--trusted-publisher` / `--min-sequence` flags, and persisted sequence floors.
 */
export function verifyCliMarketplaceCatalog(input: {
  readonly flagArgs: readonly string[];
  readonly rawParsed: unknown;
  readonly ecosystemDir: string;
  readonly managedPolicy: ManagedPolicy | null;
  readonly valueFlags: ReadonlySet<string>;
  readonly readFlag: (args: readonly string[], name: string, valueFlags: ReadonlySet<string>) => string | undefined;
  readonly readBooleanFlag: (
    args: readonly string[],
    names: readonly string[],
    valueFlags: ReadonlySet<string>,
  ) => { readonly value: boolean; readonly error?: string | undefined };
  readonly recordSequenceFloor: boolean;
}): VerifyCliMarketplaceCatalogResult {
  const {
    flagArgs,
    rawParsed,
    ecosystemDir,
    managedPolicy,
    valueFlags,
    readFlag,
    readBooleanFlag,
    recordSequenceFloor,
  } = input;

  const requireSignedFlag = readBooleanFlag(flagArgs, ['--require-signed'], valueFlags);
  if (requireSignedFlag.error) {
    return { ok: false, error: requireSignedFlag.error, exitCode: 2, code: 'usage_error' };
  }
  const rawMinSeq = readFlag(flagArgs, '--min-sequence', valueFlags);
  let callerMinSeq = 0;
  if (rawMinSeq !== undefined) {
    const parsedSeq = Number.parseInt(rawMinSeq, 10);
    if (!Number.isInteger(parsedSeq) || parsedSeq < 1) {
      return {
        ok: false,
        error: `Invalid --min-sequence "${rawMinSeq}" (expected positive integer)`,
        exitCode: 2,
        code: 'usage_error',
      };
    }
    callerMinSeq = parsedSeq;
  }

  const lockedSettings = managedPolicy?.lockedSettings;
  const lockedRequireSigned = lockedSettings?.['plugins.catalog.requireSigned'] === true;
  const requireSigned = lockedRequireSigned ? true : requireSignedFlag.value;

  const rawLockedFps = lockedSettings?.['plugins.catalog.trustedPublisherFingerprints'];
  const lockedFingerprints = Array.isArray(rawLockedFps)
    ? rawLockedFps
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v.length > 0)
    : undefined;
  const cliFingerprints = readAllFlagValues(flagArgs, '--trusted-publisher', valueFlags);
  const trustedPublisherFingerprints =
    lockedFingerprints !== undefined
      ? lockedFingerprints
      : cliFingerprints.length > 0
        ? cliFingerprints
        : undefined;

  const storedSeqs = readStoredCatalogSequencesCli(ecosystemDir);
  const peekCatalogId =
    rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)
    && typeof (rawParsed as Record<string, unknown>)['catalogId'] === 'string'
      ? ((rawParsed as Record<string, unknown>)['catalogId'] as string).trim()
      : undefined;
  const storedFloor = peekCatalogId ? (storedSeqs[peekCatalogId] ?? 0) : 0;
  const effectiveMinSequence = Math.max(storedFloor, callerMinSeq);

  const index = parseMarketplaceIndex(rawParsed, {
    requireSigned,
    ...(trustedPublisherFingerprints !== undefined ? { trustedPublisherFingerprints } : {}),
    ...(effectiveMinSequence > 0 ? { minSequence: effectiveMinSequence } : {}),
  });

  if (recordSequenceFloor && index.version === 2) {
    const prev = storedSeqs[index.catalogId] ?? 0;
    if (index.sequence > prev) {
      writeStoredCatalogSequencesCli(ecosystemDir, {
        ...storedSeqs,
        [index.catalogId]: index.sequence,
      });
    }
  }
  return { ok: true, index };
}
