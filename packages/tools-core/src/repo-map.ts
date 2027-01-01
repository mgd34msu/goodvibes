/** The agent's tool that shows which source files there are, with what is declared in each. */
import { closeSync, fstatSync } from 'node:fs';
import { shortTitle } from '@goodvibes/contracts';
import { placesClosedToCommands, TO_READ } from '@goodvibes/sandbox';
import { z } from 'zod';
import { isNoAccessError, leftOutNote } from './file-search.ts';
import { readableFileText } from './file-text.ts';
import { ALL_OF_PROJECT, pathPattern, walkFiles, type LeftOut } from './file-walk.ts';
import { Ignored } from './ignored-files.ts';
import type { CoreToolDefinition, ToolExecutionContext, ToolRunOutput } from './index.ts';
import { paceProgress } from './mcp/progress.ts';
import { resolveWorkspaceRoots } from './multi-workspace.ts';
import { searchPace, TOLD_BY_BYTES, type SearchPace } from './search-in-file.ts';
import { Enough, foldersOf, isSensitiveByLink, isSensitiveIn, mayBeSearched, OFFSET, openedFolder, openIn, SAID_AFTER_MS, shownIn, type SearchedFolder } from './search-tools.ts';
import { textPieces } from './text-lines.ts';

export interface RepoMapInput {
  readonly dir?: string | undefined;
  readonly maxFiles?: number | undefined;
  readonly offset?: number | undefined;
}

const MOST_FILES = 200;
const FILES_AT_ONCE = 80;
/** So many lines of each file are shown. */
const FROM_EACH_FILE = 12;
const LONGEST_SHOWN = 100;
/** A declaration begins its line, however long that is. */
const LOOKED_AT = 1_000;

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|rs|py|go)$/;
/** How a line begins that declares something, by the end of the file's name. Everything else is JavaScript or TypeScript. */
const DECLARATIONS: Readonly<Record<string, RegExp>> = {
  rs: /^(?:(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?(?:fn|struct|enum|trait|type)|pub(?:\([^)]*\))?\s+(?:const|static|mod|union))\s+[\p{L}_]/u,
  py: /^(?:(?:async\s+)?def|class|type)\s+[\p{L}_][\p{L}\p{N}_]*\s*[([:=]/u,
  go: /^(?:func\s+[\p{L}_(]|type\s+[\p{L}_(]|(?:const|var)\s+\p{Lu})/u,
};
const SCRIPT_DECLARATION = new RegExp([
  String.raw`^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:`,
  String.raw`(?:async\s+)?function(?:\s+|\s*\*\s*)[\p{L}_$][\p{L}\p{N}_$]*\s*[(<]`,
  String.raw`|(?:(?:abstract\s+)?class|interface|(?:const\s+)?enum|namespace)\s+[\p{L}_$][\p{L}\p{N}_$]*(?=$|[\s{<])(?!\s*[=:(.,;)])`,
  String.raw`|type\s+[\p{L}_$][\p{L}\p{N}_$]*\s*(?:$|[<=])(?!=)`,
  String.raw`|const\s+[\p{L}_$][\p{L}\p{N}_$]*\s*(?::[^=]*)?=\s*(?:async\s+)?(?:\(|function\b|<|[\p{L}_$][\p{L}\p{N}_$]*\s*=>)`,
  ')',
  // What is only exported, or has no name of its own.
  String.raw`|^export\s+(?:declare\s+)?(?:const|let|var)\s+[\p{L}_$[{]`,
  String.raw`|^export\s+default\s+(?:async\s+)?(?:function\b|(?:abstract\s+)?class\b)`,
  String.raw`|^declare\s+(?:(?:const|let|var)\s+[\p{L}_$]|module\s|global\b)`,
].join(''), 'u');
/** What the rest of the program can use wherever it stands. */
const EXPORTED = /^(?:export|declare|pub)\b/;

interface Declared {
  readonly line: number;
  readonly text: string;
}

/**
 * What is declared in a file of any size, and how many lines do that. Where not all of them are shown, what stands within something
 * else comes last. None for a file that holds no text.
 */
async function declarationsIn(path: string, fd: number, most: number, pace: SearchPace): Promise<{ readonly shown: readonly string[]; readonly total: number } | undefined> {
  const declaration = DECLARATIONS[path.slice(path.lastIndexOf('.') + 1)] ?? SCRIPT_DECLARATION;
  const [outer, inner]: [Declared[], Declared[]] = [[], []];
  let [total, isFirst] = [0, true];
  for await (const { bytes, line, before } of textPieces(fd)) {
    if (isFirst && bytes.subarray(0, TOLD_BY_BYTES).includes(0)) return undefined;
    isFirst = false;
    for (const [i, text] of readableFileText(bytes).split('\n').entries()) {
      // The line began in the piece before.
      if (i === 0 && before > 0) continue;
      const beginning = text.slice(0, LOOKED_AT).trim();
      if (!declaration.test(beginning)) continue;
      total += 1;
      const list = (text.startsWith(' ') || text.startsWith('\t')) && !EXPORTED.test(beginning) ? inner : outer;
      if (list.length < most) list.push({ line: line + i, text: beginning });
      if (pace.isDue()) await pace.rest();
    }
    if (pace.isDue()) await pace.rest();
  }
  const shown = [...outer, ...inner.slice(0, most - outer.length)].sort((a, b) => a.line - b.line);
  return { shown: shown.map(({ line, text }) => `  L${line}: ${shortTitle(text, LONGEST_SHOWN)}`), total };
}

async function mapHere({ dir, offset = 0, maxFiles = FILES_AT_ONCE }: RepoMapInput, ctx: ToolExecutionContext): Promise<ToolRunOutput> {
  const roots = resolveWorkspaceRoots(ctx);
  const [unreadable, missing, entries]: [string[], string[], string[]] = [[], [], []];
  const folders = foldersOf(roots, dir, { unreadable, missing }, placesClosedToCommands()).filter(mayBeSearched);
  const pace = searchPace(ctx.signal);
  const enough = new Enough();
  let [total, next, isAtLeast, isCut] = [0, 0, false, false];
  const progress = ctx.onProgress && paceProgress(ctx.onProgress);
  const began = performance.now();
  const sayFrom = began + SAID_AFTER_MS;

  const add = async (folder: SearchedFolder, path: string, open: () => number, most: number): Promise<void> => {
    let fd: number;
    try {
      fd = open();
    } catch (err) {
      // It may have gone since it was listed.
      if (isNoAccessError(err)) unreadable.push(shownIn(folder, path));
      return;
    }
    try {
      if (await isSensitiveByLink(folder, path, fstatSync(fd), began)) return;
      const found = await declarationsIn(path, fd, most, pace);
      const { shown = [], total: count = 0 } = found ?? {};
      if (count > shown.length) isCut = true;
      const note = !found ? ' (holds no text)' : count > shown.length ? ` (${shown.length} of ${count} shown)` : '';
      entries.push([shownIn(folder, path) + note, ...shown].join('\n'));
    } finally {
      closeSync(fd);
    }
  };

  try {
    for (const folder of folders) {
      if (folder.file) {
        total = 1;
        next = 1;
        if (offset === 0) await add(folder, folder.file, openIn(folder, folder.file), Infinity);
        continue;
      }
      const top = openedFolder(folder, unreadable);
      if (!top) continue;
      const left: LeftOut = { unreadable: [], unnamed: [] };
      const isLeftOut = (path: string): boolean => isSensitiveIn(folder, path.endsWith('/') ? `${path}_` : path) || !(path.endsWith('/') || SOURCE_FILE.test(path));
      try {
        const above = await Ignored.above(folder.dir, folder.root, pace);
        for await (const { path, name, folder: held } of walkFiles(top, pathPattern('**'), left, ctx.signal, isLeftOut, { named: ALL_OF_PROJECT, above })) {
          isAtLeast = enough.isOver(() => entries.length === maxFiles);
          if (isAtLeast) break;
          total += 1;
          if (progress && performance.now() > sayFrom) progress.said(`${total} files found so far`);
          if (total <= offset || entries.length === maxFiles) continue;
          next = total;
          await add(folder, path, () => held.open(name, TO_READ), FROM_EACH_FILE);
        }
      } finally {
        top.close();
      }
      unreadable.push(...left.unreadable.map((path) => shownIn(folder, path)));
      if (isAtLeast) break;
    }
  } finally {
    progress?.end();
  }
  ctx.signal.throwIfAborted();

  const all = `${isAtLeast ? 'more than ' : ''}${total}`;
  const notes: string[] = [];
  if (next > 0 && next < total) notes.push(`[Files ${offset + 1}-${next} of ${all}. Pass offset=${next} for the next ones, or name a folder with \`dir\`.]`);
  else if (offset > 0) notes.push(offset < total ? `[Files ${offset + 1}-${total} of ${total}.]` : `[There are only ${total} files.]`);
  if (isCut) notes.push('[A file as `dir` gives all that is declared in it.]');
  const body = entries.length > 0 ? entries.join('\n') : total > 0 ? '' : '(no source files found)';
  return {
    ok: true,
    output: [body, ...notes].filter(Boolean).join('\n') + leftOutNote({ unreadable, missing }),
    summary: `${entries.length < total ? `${entries.length} of ${all}` : total} ${total === 1 ? 'file' : 'files'} mapped`,
  };
}

export function createRepoMapTool(): CoreToolDefinition<RepoMapInput> {
  return {
    name: 'repo_map',
    riskClass: 'read',
    description: 'Generate a concise code map of workspace files and exported/top-level symbols (TS/JS/Rust/Python/Go), sorted by path. What is ignored by .gitignore and the like is left out, and so is node_modules (without a Git repository also dist, target and the like), unless `dir` names it.',
    inputSchema: z.object({
      dir: z.string().optional().describe('Subdirectory inside workspace, or one file'),
      maxFiles: z.number().int().min(1).max(MOST_FILES).optional(),
      offset: OFFSET.describe('How many files to leave out, to get the next ones'),
    }),
    describeActivity(input) {
      return {
        label: `Mapping repository${input.dir ? ` (${input.dir})` : ''}`,
        detail: input.dir ?? '.',
        ...(input.dir ? { targetPaths: [input.dir] } : {}),
      };
    },
    execute: mapHere,
  };
}
