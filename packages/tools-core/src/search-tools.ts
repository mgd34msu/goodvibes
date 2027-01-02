/** The agent's tools for finding files by their names, and lines by what is in them. */
import { closeSync, fstatSync, lstatSync, type Stats } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import {
  assertWithinAnyWorkspace,
  assertWithinWorkspace,
  gitIgnoreFolder,
  isInOneOf,
  isPathAtOrInside,
  openFolder,
  openInPlace,
  placesClosedToCommands,
  removeIfUnfinished,
  runContained,
  TO_READ,
  withSlashes,
  type HeldFolder,
} from '@goodvibes/sandbox';
import { z } from 'zod';
import { canOpenFolder, canRead, isNoAccessError, leftOutNote, ripgrepMessages } from './file-search.ts';
import { encodeFileText } from './file-text.ts';
import { filesIn, filesLike, fitsPattern, patternOfFiles, walkFiles, type FilesToSearch, type LeftOut } from './file-walk.ts';
import { Ignored, ignoresPlacesEverywhere, repositoryAbove } from './ignored-files.ts';
import type { CoreToolDefinition, ToolExecutionContext, ToolRunOutput } from './index.ts';
import { paceProgress } from './mcp/progress.ts';
import { folderNotThere, resolveWorkspaceRoots, type ResolvedWorkspaceRoots } from './multi-workspace.ts';
import { isSensitiveByOtherName, isSensitiveWorkspaceFilePath, SENSITIVE_RIPGREP_EXCLUDE_GLOBS } from './sensitive-files.ts';
import { searchFile, searchPace, wantedPattern, wantedText, type SearchPace, type Wanted } from './search-in-file.ts';
import { Found, MOST_FOUND_BYTES, OLD_BYTES, RipgrepReader, type SearchedFile, type SearchResult } from './text-search.ts';

export interface GlobInput {
  readonly pattern: string;
  readonly dir?: string | undefined;
  readonly maxResults?: number | undefined;
  readonly offset?: number | undefined;
}

export interface GrepInput {
  readonly query: string;
  readonly dir?: string | undefined;
  readonly regex?: boolean | undefined;
  readonly glob?: string | undefined;
  readonly maxMatches?: number | undefined;
  readonly offset?: number | undefined;
}

export const MOST_FILES = 500;
export const FILES_AT_ONCE = 200;
export const MOST_MATCHES = 200;
export const MATCHES_AT_ONCE = 100;

const NAMED_AT_MOST = 10;

function named(names: readonly string[], count = names.length, what = 'more'): string {
  const shown = names.slice(0, NAMED_AT_MOST);
  return `${shown.join(', ')}${count > shown.length ? ` and ${count - shown.length} ${what}` : ''}`;
}

export interface FoundFiles {
  readonly files: readonly string[];
  /** How many there are, or at least so many. */
  readonly total: number;
  readonly isAtLeast?: boolean | undefined;
  /** The first one that isn't among `files`. */
  readonly next: number;
  readonly unreadable: readonly string[];
  /** Folders of the workspace. */
  readonly missing?: readonly string[] | undefined;
  readonly unnamed: readonly string[];
}

/** What `glob` gives, from this computer and from another. */
export function showFiles({ offset = 0 }: Pick<GlobInput, 'offset'>, found: FoundFiles): ToolRunOutput {
  const { files, total, isAtLeast, next, unnamed } = found;
  const all = `${isAtLeast ? 'more than ' : ''}${total}`;
  const notes: string[] = [];
  if (next < total) notes.push(`[Files ${offset + 1}-${next} of ${all}. Pass offset=${next} for the next ones, or narrow the pattern or \`dir\`.]`);
  else if (offset > 0) notes.push(offset < total ? `[Files ${offset + 1}-${total} of ${total}.]` : `[There are only ${total} files.]`);
  if (total === 0 && unnamed.length > 0) {
    notes.push(`[Not looked in, as they are hidden or hold what is installed or built: ${named([...unnamed].sort())}. A pattern that names such a folder finds what is in it.]`);
  }
  const body = files.length > 0 ? files.join('\n') : total > 0 ? '' : '(no matches)';
  return {
    ok: true,
    output: [body, ...notes].filter(Boolean).join('\n') + leftOutNote(found),
    summary: files.length < total ? `${files.length} of ${all} files` : `${total} files`,
  };
}

export interface FoundMatches extends SearchResult {
  /** Not all files were searched, as there was enough before them. */
  readonly isAtLeast?: boolean | undefined;
  readonly unreadable: readonly string[];
  /** Folders of the workspace. */
  readonly missing?: readonly string[] | undefined;
  /** Files that were only searched up to a byte that is in no text. */
  readonly partlySearched: readonly string[];
}

/** What `grep` gives, from this computer and from another. */
export function showMatches({ offset = 0 }: Pick<GrepInput, 'offset'>, found: FoundMatches): ToolRunOutput {
  const { lines, total, isAtLeast, fileCount, next, others, otherFileCount, changed, partlySearched } = found;
  const inFiles = `in ${fileCount} ${fileCount === 1 ? 'file' : 'files'}`;
  const all = isAtLeast ? `more than ${total}` : String(total);
  const notes: string[] = [];
  if (lines.some((line) => line.character !== undefined)) {
    notes.push('[Of a long line only the part around the match is shown. `read` with startLine and startColumn gives more of it.]');
  }
  if (next < total) {
    const where = named(others.map(({ path, count, isCut }) => `${path} (${isCut ? 'more than ' : ''}${count})`), otherFileCount, 'more files');
    notes.push(`[Matches ${offset + 1}-${next} of ${isAtLeast ? `${all}, counted ${inFiles}` : `${all} ${inFiles}`}. Pass offset=${next} for the next ones, or narrow \`dir\`, \`glob\` or the query. The others are in ${where}.]`);
  } else if (offset > 0) {
    notes.push(offset < total ? `[Matches ${offset + 1}-${total} of ${total} ${inFiles}.]` : `[There are only ${total} matches.]`);
  }
  if (partlySearched.length > 0) notes.push(`[Searched only up to a byte that is in no text: ${named(partlySearched)}]`);
  if (changed.length > 0) notes.push(`[Changed during the search, so matches in them may be missing here: ${named(changed)}]`);
  const body = lines.length > 0
    ? lines.map(({ path, line, text, character }) => `${path}:${line}:${text}${character === undefined ? '' : ` [at character ${character}]`}`).join('\n')
    : total > 0 ? '' : '(no matches)';
  const shown = Math.max(0, next - offset);
  return {
    ok: true,
    output: [body, ...notes].filter(Boolean).join('\n') + leftOutNote(found),
    summary: shown < total ? `${shown} of ${all} matches` : `${total} matches`,
  };
}

const failed = (error: string): ToolRunOutput => ({ ok: false, output: '', error });

/** `glob`, wherever the files are: `find` looks for them, or says what is wrong. */
export async function globFiles(input: GlobInput, find: () => Promise<FoundFiles | string>): Promise<ToolRunOutput> {
  const { pattern } = input;
  if (pattern.startsWith('/') || pattern.split(/[\\/]/).includes('..')) return failed(`Refused unsafe glob pattern "${pattern}"`);
  const found = await find();
  return typeof found === 'string' ? failed(found) : showFiles(input, found);
}

/** `grep`, wherever the files are. `glob` is the pattern for their names as it is to be used. */
export async function grepFiles(input: GrepInput, search: (glob: string | undefined) => Promise<FoundMatches | string>): Promise<ToolRunOutput> {
  const { glob: given, query } = input;
  const [, not = '', core = ''] = /^(!?)(?:\.\/+)*([^]*)$/.exec(given ?? '') ?? [];
  if (given !== undefined && (/^[\\/-]/.test(given) || /^[\\/]/.test(core) || given.includes('\0') || core.split(/[\\/]/).includes('..'))) {
    return failed(`Invalid glob pattern "${given}": leading "/", leading "-", and ".." path segments are not allowed.`);
  }
  if (query.includes('\n')) return failed('A search finds text within one line, and the query has a line break.');
  const found = await search(core ? not + core : undefined);
  return typeof found === 'string' ? failed(found) : showMatches(input, found);
}

/** When there is enough, the others are only counted, for as long again as it took and at least so long. */
export const COUNTED_ON_MS = 100;

export class Enough {
  private readonly began = performance.now();
  private since: number | undefined;

  /** Whether not to go on. Once there is enough, this is not asked again. */
  isOver(hasEnough: () => boolean): boolean {
    if (this.since === undefined && !hasEnough()) return false;
    const now = performance.now();
    this.since ??= now;
    return now - this.since > Math.max(COUNTED_ON_MS, this.since - this.began);
  }
}

export interface SearchedFolder {
  /** The folder of the workspace it is in, and its own real path. */
  readonly root: string;
  readonly dir: string;
  /** Only this file in it. */
  readonly file?: string | undefined;
  /** What stands before the paths in it, so that `read` finds them: nothing in the first folder of the workspace. */
  readonly shownAs: string;
  /** The places in the workspace that commands can't read, without those that it lies in itself. */
  readonly closed: ReadonlySet<string>;
  /** It is one itself, or lies in one, and was asked for by its name, which the person has allowed. */
  readonly isClosed: boolean;
}

interface NotReached {
  readonly unreadable: string[];
  readonly missing: string[];
}

/** The folder that is asked for, or all of the workspace. One that can't be reached is noted. */
export function foldersOf(roots: ResolvedWorkspaceRoots, dir: string | undefined, { unreadable, missing }: NotReached, closed: readonly string[] = []): readonly SearchedFolder[] {
  const first = assertWithinWorkspace(roots.primaryRoot, '.');
  const inRoot = (root: string, asked: string, file?: string): SearchedFolder => {
    const at = file === undefined ? asked : dirname(asked);
    const below = root === first ? withSlashes(relative(root, at)) : at;
    const inWorkspace = closed.filter((place) => place !== root && isPathAtOrInside(place, root));
    return {
      root,
      dir: at,
      file,
      shownAs: below && !below.endsWith('/') ? `${below}/` : below,
      closed: new Set(inWorkspace.filter((place) => !isPathAtOrInside(asked, place))),
      isClosed: inWorkspace.some((place) => isPathAtOrInside(asked, place)),
    };
  };
  const isThere = (root: string): boolean => {
    try {
      return lstatSync(root, { throwIfNoEntry: false }) !== undefined;
    } catch {
      return true; // It is in a folder that may not be opened, which is noted when it is opened itself.
    }
  };
  if (dir === undefined) {
    const all = roots.allRoots.map((one) => assertWithinWorkspace(one, '.'));
    missing.push(...all.filter((root) => !isThere(root)));
    if (missing.length === all.length) throw new Error(folderNotThere(roots.primaryRoot));
    return all.filter((root) => !missing.includes(root)).map((root) => inRoot(root, root));
  }
  try {
    const { root, resolvedPath } = assertWithinAnyWorkspace(roots.allRoots, dir);
    const at = lstatSync(resolvedPath, { throwIfNoEntry: false });
    if (!at) throw new Error(isThere(root) ? `There is no folder "${dir}" in the workspace.` : folderNotThere(root));
    return [inRoot(root, resolvedPath, at.isDirectory() ? undefined : basename(resolvedPath))];
  } catch (err) {
    // It is in a folder that may not be opened.
    if (!isNoAccessError(err)) throw err;
    unreadable.push(dir);
    return [];
  }
}

export const shownIn = (folder: SearchedFolder, path: string): string => (path === '.' ? folder.shownAs.replace(/(?<=.)\/$/, '') || '.' : folder.shownAs + path);

/** One that may not be opened is noted. */
export function openedFolder(folder: SearchedFolder, unreadable: string[]): HeldFolder | undefined {
  try {
    return openFolder(folder.dir);
  } catch (err) {
    if (!isNoAccessError(err)) throw err;
    unreadable.push(shownIn(folder, '.'));
    return undefined;
  }
}

function isFolder(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    // Not there, or in a folder that may not be opened, which the search says itself.
    return false;
  }
}

export const OFFSET = z.number().int().nonnegative().optional();

async function findHere({ pattern, dir, offset = 0, maxResults = FILES_AT_ONCE }: GlobInput, ctx: ToolExecutionContext): Promise<FoundFiles | string> {
  const roots = resolveWorkspaceRoots(ctx);
  const [unreadable, missing, unnamed, files]: [string[], string[], string[], string[]] = [[], [], [], []];
  const enough = new Enough();
  let [total, isAtLeast] = [0, false];
  const { wanted, excluded } = patternOfFiles(pattern);
  const isLeftOut = (path: string): boolean => excluded !== undefined && !path.endsWith('/') && fitsPattern(excluded, path);
  const folders = foldersOf(roots, dir, { unreadable, missing });
  if (folders[0]?.file) return `"${dir}" is a file, not a folder.`;
  for (const folder of folders) {
    const left: LeftOut = { unreadable: [], unnamed: [] };
    const top = openedFolder(folder, unreadable);
    if (!top) continue;
    try {
      for await (const { path } of walkFiles(top, wanted, left, ctx.signal, isLeftOut)) {
        if (removeIfUnfinished(join(folder.dir, path))) continue;
        if (enough.isOver(() => files.length === maxResults)) {
          isAtLeast = true;
          break;
        }
        total += 1;
        if (total > offset && files.length < maxResults) files.push(shownIn(folder, path));
      }
    } finally {
      top.close();
    }
    unreadable.push(...left.unreadable.map((path) => shownIn(folder, path)));
    unnamed.push(...left.unnamed.map((path) => shownIn(folder, path)));
    if (isAtLeast) break;
  }
  ctx.signal.throwIfAborted();
  return { files, total, isAtLeast, next: Math.min(total, offset + files.length), unreadable, missing, unnamed };
}

export function createGlobTool(): CoreToolDefinition<GlobInput> {
  return {
    name: 'glob',
    riskClass: 'read',
    description: 'Find workspace files matching a glob pattern, sorted by path. Hidden folders and those like node_modules or dist are looked in when the pattern names them.',
    inputSchema: z.object({
      pattern: z.string().min(1).describe('Glob pattern such as "**/*.ts"'),
      dir: z.string().optional().describe('Optional subdirectory inside workspace'),
      maxResults: z.number().int().positive().max(MOST_FILES).optional(),
      offset: OFFSET.describe('How many files to leave out, to get the next ones'),
    }),
    describeActivity(input) {
      return {
        label: `Finding ${input.pattern}`,
        detail: input.pattern,
        ...(input.dir ? { targetPaths: [input.dir] } : {}),
      };
    },
    execute: (input, ctx) => globFiles(input, () => findHere(input, ctx)),
  };
}

const NO_ASCII = /[^\x00-\x7f]/;

/** What a search through all its folders gathers. */
interface Search {
  readonly began: number;
  readonly found: Found;
  readonly folders: readonly SearchedFolder[];
  readonly unreadable: string[];
  readonly partlySearched: string[];
  isAtLeast: boolean;
  readonly say: () => void;
}

/** Whether a file is known to hold passwords or keys, or is in a place that commands can't read either. */
export function isSensitiveIn(folder: SearchedFolder, path: string): boolean {
  const real = join(folder.dir, path);
  return isSensitiveWorkspaceFilePath(relative(folder.root, real).replaceAll('\\', '/')) || (folder.closed.size > 0 && isInOneOf(real, folder.closed));
}

/** Whether it is one by another name that it has in the workspace. `file` is what is there, and `began` when the search began. */
export const isSensitiveByLink = (folder: SearchedFolder, path: string, file: Stats, began: number): Promise<boolean> =>
  isSensitiveByOtherName(folder.root, join(folder.dir, path), file, began, (name) => isSensitiveIn({ ...folder, dir: folder.root }, name));

/** Whether what is asked for may be read at all. */
export const mayBeSearched = (folder: SearchedFolder): boolean => (!folder.file && folder.dir === folder.root) || !isSensitiveIn(folder, folder.file ?? '_');

export const openIn = (folder: SearchedFolder, path: string) => (): number => openInPlace(join(folder.dir, path));

/** Searches the file that `open` gives, which is certain to be the one with this path. */
async function searchIn(folder: SearchedFolder, file: SearchedFile, open: () => number, wanted: Wanted, search: Search, pace: SearchPace): Promise<void> {
  const { found } = search;
  let fd: number;
  try {
    fd = open();
  } catch (err) {
    if (isNoAccessError(err)) search.unreadable.push(shownIn(folder, file.path));
    return;
  }
  try {
    if (await isSensitiveByLink(folder, file.path, fstatSync(fd), search.began)) return;
    await searchFile(fd, wanted, {
      add: () => {
        found.add(file, 1);
        return found.wants(file);
      },
      keep: (place) => found.keep(file, place),
    }, pace);
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether ripgrep has searched all of it. It goes by names, and a command could put a link in the place of a folder, a file
 * or a `.gitignore` at any time, so it runs in the sandbox with nothing of the person's in it but the workspace. `secret`:
 * files that are another name of one with passwords. It doesn't leave them out by itself; those it finds something in are added.
 */
async function searchWithRipgrep(
  program: string,
  { query, regex }: GrepInput,
  wanted: Wanted | undefined,
  { glob, named: { folder: below, isHidden, never } }: FilesToSearch,
  search: Search,
  ctx: ToolExecutionContext,
  roots: ResolvedWorkspaceRoots,
  secret: Set<string>,
): Promise<boolean> {
  // Older files have other bytes for the letters that are not in ASCII, so those with any that a pattern can find are
  // looked for in the same go.
  const marksOldFiles = regex && wanted?.fitsOldLetters;
  if (search.folders.some((folder) => folder.isClosed)) return false;
  for (const [number, folder] of search.folders.entries()) {
    if (!canOpenFolder(folder.dir)) {
      search.unreadable.push(shownIn(folder, '.'));
      continue;
    }
    // What the pattern names is searched although it is hidden or ignored.
    const path = folder.file ? `./${folder.file}` : below && isFolder(join(folder.dir, below)) ? `./${below}` : '.';
    const args: string[] = isHidden ? ['--hidden'] : [];
    // It doesn't see all of a repository whose top is the home folder.
    if (repositoryAbove(folder.dir)) args.push('--no-require-git');
    // The last ones count, so that the pattern that was given can't take those before it back.
    for (const one of [...(glob ? [glob] : []), ...SENSITIVE_RIPGREP_EXCLUDE_GLOBS, ...never.map((name) => `!${name}`)]) args.push('--glob', one);
    args.push('-e', query, ...(marksOldFiles ? ['-e', OLD_BYTES] : []), '--', path);
    const run = async (how: readonly string[], onOutput: (piece: Uint8Array) => void): Promise<boolean> => {
      const messages: Uint8Array[] = [];
      const { exitCode } = await runContained([program, '--no-config', '--no-ignore-messages', '--no-follow', '--color', 'never', '-H', '-0', ...(regex ? ['--crlf'] : ['-F']), ...how, ...args], {
        cwd: folder.dir,
        workspaceRoot: ctx.workspaceRoot,
        additionalWorkspaceRoots: roots.additionalRoots,
        useBubblewrap: true,
        readOnlyCwd: true,
        noOtherPrograms: true,
        extraRoBinds: folder.dir === folder.root ? [] : [folder.root],
        settingsFolder: gitIgnoreFolder() ?? undefined,
        signal: ctx.signal,
        onOutput,
        onErrorOutput: (piece) => { messages.push(piece); },
      });
      ctx.signal.throwIfAborted();
      const said = Buffer.concat(messages).toString();
      if (exitCode === 0 || (exitCode === 1 && said === '')) return true;
      // It also ends with 2 when all went well but for a few files and folders it could not open.
      const { unreadable, isAll } = ripgrepMessages(said);
      if (exitCode !== 2 || !isAll) return false;
      for (const one of unreadable) {
        if (isSensitiveIn(folder, one)) continue;
        // Landlock can't let a folder be listed that holds something closed, although all the rest may be read.
        if (canRead(join(folder.dir, one))) return false;
        const shown = shownIn(folder, one);
        if (!search.unreadable.includes(shown)) search.unreadable.push(shown);
      }
      return true;
    };

    const isSecret = (one: string): boolean => isSensitiveIn(folder, one) || secret.has(join(folder.dir, one));
    const reader = new RipgrepReader(search.found, number, isSecret);
    const inOldFiles: Uint8Array[] = [];
    const areDone = await Promise.all([
      run(['--heading', '-o', '-n', '--column', '-b', '-M', String(MOST_FOUND_BYTES)], (piece) => {
        reader.add(piece);
        search.say();
      }),
      !regex && NO_ASCII.test(query) && encodeFileText(query, 'windows-1252').ok
        ? run(['-l', '--encoding', 'windows-1252'], (piece) => { inOldFiles.push(piece); })
        : true,
    ]);
    if (areDone.includes(false)) return false;
    for (const file of reader.partlySearched) if (!reader.old.has(file)) search.partlySearched.push(shownIn(folder, file.path));
    const known = search.found.pathsIn(number);
    const pace = searchPace(ctx.signal);
    for (const one of known) {
      const real = join(folder.dir, one);
      const file = lstatSync(real, { throwIfNoEntry: false });
      if (file && await isSensitiveByLink(folder, one, file, search.began)) secret.add(real);
      if (pace.isDue()) await pace.rest();
    }
    if (!wanted) continue;
    const old = Buffer.concat(inOldFiles).toString().split('\0').map((one) => one.replace(/^\.\//, ''))
      .filter((one) => one !== '' && !known.has(one) && !isSecret(one));
    for (const file of [...reader.old, ...old.map((one) => search.found.file(number, one))]) {
      await searchIn(folder, file, openIn(folder, file.path), wanted, search, pace);
    }
  }
  return true;
}

async function searchAlone(wanted: Wanted, { glob, named }: FilesToSearch, search: Search, ctx: ToolExecutionContext): Promise<void> {
  const { wanted: pattern, excluded } = patternOfFiles(glob ?? '**', true);
  const isExcluded = (path: string): boolean => excluded !== undefined && fitsPattern(excluded, path);
  const pace = searchPace(ctx.signal);
  const enough = new Enough();
  const { found } = search;
  /** The count can also end within a file, which is why every file has its own one. */
  const searchOne = async (folder: SearchedFolder, file: SearchedFile, open: () => number): Promise<void> => {
    const rest = async (): Promise<void> => {
      await pace.rest();
      search.say();
      if (!enough.isOver(() => found.hasEnough(file))) return;
      file.isCut = true;
      search.isAtLeast = true;
      throw new Error('There is enough.');
    };
    try {
      await searchIn(folder, file, open, wanted, search, { isDue: pace.isDue, rest });
    } catch (err) {
      if (!file.isCut) throw err;
    }
    found.close(file);
    search.say();
  };
  for (const [number, folder] of search.folders.entries()) {
    if (folder.file) {
      await searchOne(folder, found.file(number, folder.file), openIn(folder, folder.file));
      continue;
    }
    const left: LeftOut = { unreadable: [], unnamed: [] };
    const isLeftOut = (path: string): boolean => isSensitiveIn(folder, path.endsWith('/') ? `${path}_` : path) || isExcluded(path.replace(/\/$/, ''));
    const top = openedFolder(folder, search.unreadable);
    if (!top) continue;
    try {
      const above = await Ignored.above(folder.dir, folder.root, pace);
      for await (const { path, name, folder: held } of walkFiles(top, pattern, left, ctx.signal, isLeftOut, { named, above })) {
        search.isAtLeast ||= enough.isOver(() => found.hasEnough());
        if (search.isAtLeast) break;
        await searchOne(folder, found.file(number, path), () => held.open(name, TO_READ));
      }
    } finally {
      top.close();
    }
    search.unreadable.push(...left.unreadable.map((path) => shownIn(folder, path)));
    if (search.isAtLeast) break;
  }
}

/** A search that takes longer says how far it is. */
export const SAID_AFTER_MS = 1_000;

/** `program`: where ripgrep is, if it is there. */
async function searchHere(program: string | null, input: GrepInput, named: string | undefined, ctx: ToolExecutionContext): Promise<FoundMatches | string> {
  const { query, regex, dir, offset = 0, maxMatches = MATCHES_AT_ONCE } = input;
  const roots = resolveWorkspaceRoots(ctx);
  const [unreached, missing]: [string[], string[]] = [[], []];
  const folders = foldersOf(roots, dir, { unreadable: unreached, missing }, placesClosedToCommands());
  // What may hold secrets is left out, whether it could be opened or not.
  if (unreached.length > 0 && isSensitiveWorkspaceFilePath(join(dir!, '_').replaceAll('\\', '/'))) unreached.length = 0;
  const isOfFolder = named !== undefined && !named.startsWith('!') && folders.some((folder) => !folder.file && isFolder(join(folder.dir, named)));
  const files = isOfFolder ? filesIn(named) : filesLike(named);
  let [wanted, fault]: [Wanted | undefined, string] = [undefined, ''];
  try {
    wanted = regex ? wantedPattern(query) : wantedText(query);
  } catch (err) {
    // ripgrep knows more kinds of patterns.
    fault = err instanceof Error ? err.message : String(err);
  }
  const progress = ctx.onProgress && paceProgress(ctx.onProgress);
  const sayFrom = performance.now() + SAID_AFTER_MS;
  const newSearch = (): Search => {
    const found = new Found({ offset, maxResults: maxMatches });
    return {
      began: performance.now(),
      found,
      folders: folders.filter(mayBeSearched),
      unreadable: [...unreached],
      partlySearched: [],
      isAtLeast: false,
      say: () => {
        if (progress && performance.now() > sayFrom) progress.said(`${found.total} found so far`);
      },
    };
  };
  let search = newSearch();
  try {
    // For ripgrep, `?` and `[a-z]` stand for a byte of a name, and most letters have more than one outside ASCII.
    const isForRipgrep = program !== null && !/(?:^|[^\\])[?[]/.test(files.glob ?? '') && !await ignoresPlacesEverywhere(searchPace(ctx.signal));
    // The sandbox, for one, doesn't take a workspace that lies in a protected place.
    const secret = new Set<string>();
    let isDone = false;
    for (let known = -1; isForRipgrep && known < secret.size;) {
      // It gives what is in a file before anybody can see what else that is called, so then all is searched without it.
      if (known >= 0) search = newSearch();
      known = secret.size;
      isDone = await searchWithRipgrep(program, input, wanted, files, search, ctx, roots, secret).catch(() => false);
      ctx.signal.throwIfAborted();
      if (!isDone) break;
    }
    ctx.signal.throwIfAborted();
    if (!isDone) {
      if (!wanted) return fault;
      search = newSearch();
      await searchAlone(wanted, files, search, ctx);
    }
  } finally {
    progress?.end();
  }
  const inFolder = (file: SearchedFile): SearchedFolder => search.folders[file.folder]!;
  const result = await search.found.result((file) => join(inFolder(file).dir, file.path), (file) => shownIn(inFolder(file), file.path));
  return { ...result, ...search, missing };
}

export function createGrepTool(env: Readonly<Record<string, string | undefined>>): CoreToolDefinition<GrepInput> {
  return {
    name: 'grep',
    riskClass: 'read',
    description: 'Search text or regex across workspace files of any size with optional glob filter. Files that are hidden, hold no text or are ignored by .gitignore and the like are left out, unless `dir` or `glob` names their folder. Files that hold secrets, such as .env and keys, always are.',
    inputSchema: z.object({
      query: z.string().min(1).describe('Text or regular expression to search for, within one line'),
      dir: z.string().optional().describe('Subdirectory inside workspace, or one file'),
      regex: z.boolean().optional().describe('Treat query as a regular expression (default false = fixed string)'),
      glob: z.string().optional().describe('Optional file glob filter, e.g. "*.ts"'),
      maxMatches: z.number().int().positive().max(MOST_MATCHES).optional(),
      offset: OFFSET.describe('How many matches to leave out, to get the next ones'),
    }),
    describeActivity(input) {
      return {
        label: `Searching "${input.query}"`,
        detail: input.query,
        ...(input.dir ? { targetPaths: [input.dir] } : {}),
      };
    },
    execute: (input, ctx) => grepFiles(input, (glob) => {
      const program = env['PATH'] === undefined ? Bun.which('rg') : Bun.which('rg', { PATH: env['PATH'] });
      return searchHere(program, input, glob, ctx);
    }),
  };
}
