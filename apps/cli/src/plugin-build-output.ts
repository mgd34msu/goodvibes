import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { removeUnfinishedFiles, unfinishedName } from '@goodvibes/sandbox';
import { readRegularPrivateFile, writePrivateJsonAtomic } from './private-state-file.ts';

/** Bun names the module each part of `index.js` came from, so every built plugin carries this. */
export const CONFINED_PLUGIN_BUILD_NS = 'goodvibes-plugin-build-confined';

/** Folder -> file -> digest of what the last build wrote there. */
type BuildRecord = Record<string, Record<string, string>>;

const digestOf = (bytes: Buffer): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

function statOf(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
}

function bytesOfFile(path: string): Buffer | undefined {
  return statOf(path)?.isFile() ? readFileSync(path) : undefined;
}

function readRecord(recordFile: string | undefined): BuildRecord {
  const raw = recordFile ? readRegularPrivateFile(recordFile) : null;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as BuildRecord) : {};
  } catch {
    return {};
  }
}

function idOfBundleIn(dir: string): string | undefined {
  try {
    const parsed = JSON.parse(bytesOfFile(join(dir, 'goodvibes-bundle.json'))?.toString('utf8') ?? 'null') as { id?: unknown } | null;
    return typeof parsed?.id === 'string' ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

/** The files in `outDir` that an earlier build put there and that may be replaced or removed. */
function filesOfEarlierBuild(
  outDir: string,
  srcDir: string,
  newFiles: readonly string[],
  recorded: Record<string, string> | undefined,
): ReadonlySet<string> {
  const earlier = new Set<string>();
  if (bytesOfFile(join(outDir, 'index.js'))?.includes(`// ${CONFINED_PLUGIN_BUILD_NS}:`)) {
    for (const file of ['index.js', 'manifest.json', 'goodvibes-bundle.json']) earlier.add(file);
  }
  if (recorded) {
    for (const [file, digest] of Object.entries(recorded)) {
      const bytes = bytesOfFile(join(outDir, file));
      if (bytes && digestOf(bytes) === digest) earlier.add(file);
    }
  } else {
    // GoodVibes 4.3.0 kept no record. A folder inside the source that holds the same pack is its `dist`.
    const inSource = relative(srcDir, outDir);
    const id = idOfBundleIn(outDir);
    if (inSource && !inSource.startsWith('..') && !isAbsolute(inSource) && id !== undefined && id === idOfBundleIn(srcDir)) {
      for (const file of newFiles) earlier.add(file);
    }
  }
  return earlier;
}

function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
  );
}

/**
 * Moves a finished build from `stagedDir` into `outDir`. Only files that an earlier build wrote are replaced or
 * removed. If something else stands where a file has to go, nothing is changed and the error names it.
 */
export function publishPluginBuild(input: {
  readonly stagedDir: string;
  readonly outDir: string;
  readonly srcDir: string;
  readonly recordFile?: string | undefined;
}): { readonly otherFiles: readonly string[] } {
  const { stagedDir, outDir, srcDir, recordFile } = input;
  const outStat = statOf(outDir);
  if (outStat && !outStat.isDirectory()) {
    throw new Error(`Refused --out "${outDir}": output path must be a real directory.`);
  }
  const newFiles = listFiles(stagedDir).sort();
  const record = readRecord(recordFile);
  const earlier = outStat ? filesOfEarlierBuild(outDir, srcDir, newFiles, record[outDir]) : new Set<string>();

  const inTheWay = new Set<string>();
  for (const file of newFiles) {
    const segments = file.split('/');
    for (let depth = 1; depth < segments.length; depth += 1) {
      const folder = segments.slice(0, depth).join('/');
      const st = statOf(join(outDir, folder));
      if (st && !st.isDirectory() && !earlier.has(folder)) inTheWay.add(folder);
    }
    const st = statOf(join(outDir, file));
    if (!st || (st.isFile() && earlier.has(file))) continue;
    if (st.isFile() && readFileSync(join(outDir, file)).equals(readFileSync(join(stagedDir, file)))) continue;
    inTheWay.add(st.isDirectory() ? `${file}/` : file);
  }
  if (inTheWay.size > 0) {
    throw new Error(
      `Nothing was written. These already exist in "${outDir}" and are not from an earlier build: ${[...inTheWay].sort().join(', ')}. Choose another folder with --out, or move them away.`,
    );
  }

  const wanted = new Set(newFiles);
  for (const file of earlier) {
    if (wanted.has(file) || !statOf(join(outDir, file))?.isFile()) continue;
    unlinkSync(join(outDir, file));
    for (let folder = dirname(file); folder !== '.'; folder = dirname(folder)) {
      if (readdirSync(join(outDir, folder)).length > 0) break;
      rmdirSync(join(outDir, folder));
    }
  }
  const written: Record<string, string> = {};
  for (const folder of new Set(newFiles.map(dirname))) {
    mkdirSync(join(outDir, folder), { recursive: true });
    // What a build that was ended by force has left.
    removeUnfinishedFiles(join(outDir, folder), 'project');
  }
  for (const file of newFiles) {
    const bytes = readFileSync(join(stagedDir, file));
    const target = join(outDir, file);
    const partial = join(dirname(target), unfinishedName(basename(target)));
    writeFileSync(partial, bytes, { flag: 'wx' });
    renameSync(partial, target);
    written[file] = digestOf(bytes);
  }
  if (recordFile) {
    const kept = Object.entries(record).filter(([folder]) => folder !== outDir && existsSync(folder));
    writePrivateJsonAtomic(recordFile, `${JSON.stringify({ ...Object.fromEntries(kept), [outDir]: written }, null, 2)}\n`, 'plugin builds');
  }

  const otherFiles = readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => !newFiles.some((file) => file === entry.name || file.startsWith(`${entry.name}/`)))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort();
  return { otherFiles };
}
