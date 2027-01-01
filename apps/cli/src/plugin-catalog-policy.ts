import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { ManagedPolicy } from '@goodvibes/policy';
import { catalogByRules, TRUSTED_PUBLISHERS_SETTING, type GovernedMarketplaceIndex } from '@goodvibes/tools-core';
import { readRegularPrivateFile, writePrivateJsonAtomic } from './private-state-file.ts';
import { savedSetting } from './saved-setting.ts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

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

const seenCatalogsFile = (dataDir: string): string => join(dataDir, 'ecosystem', 'catalog-sequences.json');

function seenCatalogs(dataDir: string): unknown {
  const raw = readRegularPrivateFile(seenCatalogsFile(dataDir));
  if (raw === null) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

export type VerifyCliMarketplaceCatalogResult =
  | { readonly ok: true; readonly index: GovernedMarketplaceIndex }
  | { readonly ok: false; readonly error: string; readonly exitCode: number; readonly code: string };

/**
 * Checks a catalog for `plugin bundles browse` and `plugin validate --index` by the rules that go for the service too:
 * the managed policy, then the options `--require-signed`, `--trusted-publisher` and `--min-sequence`, then the
 * publishers that are saved in the settings. An older catalog than one that was seen before is refused.
 */
export function verifyCliMarketplaceCatalog(input: {
  readonly flagArgs: readonly string[];
  readonly rawParsed: unknown;
  readonly dataDir: string;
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
  const { flagArgs, rawParsed, dataDir, managedPolicy, valueFlags, readFlag, readBooleanFlag, recordSequenceFloor } = input;

  const requireSignedFlag = readBooleanFlag(flagArgs, ['--require-signed'], valueFlags);
  if (requireSignedFlag.error) {
    return { ok: false, error: requireSignedFlag.error, exitCode: 2, code: 'usage_error' };
  }
  const rawMinSeq = readFlag(flagArgs, '--min-sequence', valueFlags);
  const minSequence = rawMinSeq === undefined ? undefined : Number(rawMinSeq);
  if (rawMinSeq !== undefined && (!/^\d+$/.test(rawMinSeq) || !Number.isSafeInteger(minSequence) || minSequence === 0)) {
    return {
      ok: false,
      error: `Invalid --min-sequence "${rawMinSeq}" (expected positive integer)`,
      exitCode: 2,
      code: 'usage_error',
    };
  }
  const named = readAllFlagValues(flagArgs, '--trusted-publisher', valueFlags);

  const { index, seen } = catalogByRules(rawParsed, {
    locked: managedPolicy?.lockedSettings,
    requireSigned: requireSignedFlag.value,
    trustedPublishers: named.length > 0 ? named : undefined,
    minSequence,
    savedPublishers: savedSetting(dataDir, TRUSTED_PUBLISHERS_SETTING),
    seen: seenCatalogs(dataDir),
  });
  if (seen && recordSequenceFloor) writePrivateJsonAtomic(seenCatalogsFile(dataDir), `${JSON.stringify(seen, null, 2)}\n`, 'catalog state');
  return { ok: true, index };
}
