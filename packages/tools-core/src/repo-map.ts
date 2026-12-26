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
import { assertNoUnconsumedSecretRefs } from './secret-ref-store.ts';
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
const DECLARATION = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const\s+[A-Za-z_]\w*\s*=\s*(?:async\s+)?\(|pub\s+(?:fn|struct|enum|trait)|fn\s+|def\s+|func\s+)/;

/** What is declared in a file of any size: the first lines of that, and how many there are. None for one that holds no text. */
async function declarationsIn(fd: number, most: number, pace: SearchPace): Promise<{ readonly shown: readonly string[]; readonly total: number } | undefined> {
  const shown: string[] = [];
  let [total, isFirst] = [0, true];
  for await (const { bytes, line, before } of textPieces(fd)) {
    if (isFirst && bytes.subarray(0, TOLD_BY_BYTES).includes(0)) return undefined;
    isFirst = false;
    for (const [i, text] of readableFileText(bytes).split('\n').entries()) {
      // The line began in the piece before.
      if (i === 0 && before > 0) continue;
      const beginning = text.slice(0, LOOKED_AT).trim();
      if (!DECLARATION.test(beginning)) continue;
      total += 1;
      if (shown.length < most) shown.push(`  L${line + i}: ${shortTitle(beginning, LONGEST_SHOWN)}`);
      if (pace.isDue()) await pace.rest();
    }
    if (pace.isDue()) await pace.rest();
  }
  return { shown, total };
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
      const found = await declarationsIn(fd, most, pace);
      const { shown = [], total: count = 0 } = found ?? {};
      if (count > shown.length) isCut = true;
      const note = !found ? ' (holds no text)' : count > shown.length ? ` (the first ${shown.length} of ${count})` : '';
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
    async execute(input, ctx) {
      assertNoUnconsumedSecretRefs(input, 'repo_map tool input');
      return mapHere(input, ctx);
    },
  };
}
