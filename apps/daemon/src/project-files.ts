/** The files of a project, for the list that comes up while one is named with `@` in a message. */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { orAborted } from '@goodvibes/driver-core';
import { Pace, removeIfUnfinished, unrefTimer } from '@goodvibes/sandbox';
import { allFilesIn } from '@goodvibes/tools-core';
import { listFilesWithGit, type VcsContainmentOptions } from '@goodvibes/vcs-git';

/** A list that takes no longer is made anew before the answer: nobody sees the wait. */
const UNNOTICED_MS = 60;
/** The large list of a project that nobody asks about any more goes out of the memory. */
const KEEP_MS = 10 * 60_000;
/** Between two keys nobody asks for a moment. After it, a list that is being made isn't gone on with. */
const UNASKED_MS = 2_000;
/** Files of a folder without Git that are handed on together. */
const TOGETHER = 500;
/** Letters of a list that are made small together. */
const SMALL_TOGETHER = 200_000;

/** The paths of all files and folders, in one text: that is quick to search and small. Folders end with a slash. */
interface FileList {
  /** Every path stands between zero bytes. */
  readonly names: string;
  /** The same in small letters, sign for sign. */
  readonly search: string;
}

/** The text keeps its length: `İ` is the only letter that is longer as a small one. */
const inSmallLetters = (text: string): string => text.replaceAll('\u0130', 'I').toLowerCase();

async function listOf(files: string): Promise<FileList> {
  const pace = new Pace();
  const folders = new Set<string>();
  let last = '\0';
  for (let start = 1, end; (end = files.indexOf('\0', start)) > 0; start = end + 1) {
    const slash = files.lastIndexOf('/', end);
    if (slash < start || (slash === start + last.length - 1 && files.startsWith(last, start))) continue;
    last = files.slice(start, slash + 1);
    for (let to = last.length; to > 0 && !folders.has(last.slice(0, to)); to = last.lastIndexOf('/', to - 2) + 1) folders.add(last.slice(0, to));
    if (pace.isDue()) await pace.rest();
  }
  const names = folders.size > 0 ? `${files}${[...folders].join('\0')}\0` : files;
  const small: string[] = [];
  for (let start = 0, end; start < names.length; start = end) {
    end = names.indexOf('\0', start + SMALL_TOGETHER) + 1 || names.length;
    small.push(inSmallLetters(names.slice(start, end)));
    if (pace.isDue()) await pace.rest();
  }
  return { names, search: small.join('') };
}

/** Where in a path the text was found, the best place first. */
const PLACE = { whole: 0, nameStart: 1, pathStart: 2, name: 3, folderStart: 4, path: 5 } as const;
const PLACES = 6;
const DEPTHS = 32;

/** Where the paths begin that hold `query`, the likeliest first and those higher up before those further down. */
async function searchList({ names, search }: FileList, query: string, signal: AbortSignal | undefined): Promise<readonly number[]> {
  const pace = new Pace();
  const wanted = inSmallLetters(query);
  // What is in that folder comes right behind it, before other folders of the same name.
  const isFolder = wanted.endsWith('/');
  const found: number[][] = Array.from({ length: PLACES * DEPTHS }, () => []);
  for (let at = wanted ? search.indexOf(wanted) : 1, end; at >= 0 && at < names.length; at = wanted ? search.indexOf(wanted, end) : end + 1) {
    if (pace.isDue()) {
      await pace.rest();
      signal?.throwIfAborted();
    }
    const start = names.lastIndexOf('\0', at - 1) + 1;
    end = names.indexOf('\0', at);
    // A folder ends with a slash that its name does not begin behind.
    const nameAt = Math.max(start, names.lastIndexOf('/', end - 2) + 1);
    const nameEnd = names[end - 1] === '/' ? end - 1 : end;
    let place: number = PLACE.path;
    for (let hit = at; hit >= 0 && hit < end; hit = wanted ? search.indexOf(wanted, hit + 1) : end) {
      const isWhole = hit + wanted.length >= nameEnd && (hit === start || hit === nameAt);
      place = Math.min(place, isWhole ? (hit === start || !isFolder ? PLACE.whole : PLACE.pathStart)
        : hit === nameAt ? PLACE.nameStart
          : hit === start ? (isFolder ? PLACE.nameStart : PLACE.pathStart)
            : hit > nameAt ? PLACE.name
              : names[hit - 1] === '/' ? PLACE.folderStart : PLACE.path);
    }
    let depth = 0;
    for (let slash = names.indexOf('/', start); slash >= 0 && slash < end - 1 && depth < DEPTHS - 1; slash = names.indexOf('/', slash + 1)) depth += 1;
    found[place * DEPTHS + depth]!.push(start);
  }
  return found.flat();
}

export interface WantedFiles {
  /** A part of their paths. */
  readonly query: string;
  readonly offset: number;
  readonly limit: number;
  /** Answer when the look through the files that is under way has ended. */
  readonly wait: boolean;
}

export interface FoundFiles {
  /** Paths from the folder; those of folders end with a slash. */
  readonly files: readonly string[];
  /** How many there are in all. */
  readonly total: number;
  /** Where the next page begins. */
  readonly next?: number | undefined;
  /** The files are being looked through, so there can be more. Asked with `wait`, the answer comes when that is done. */
  readonly isListing: boolean;
}

/** The files of one folder, looked through anew while somebody asks for them. */
class ListedFolder {
  private list: FileList | undefined;
  /** False while there is only a part of the files in the list. */
  private isWhole = false;
  private problem: unknown;
  /** Ends when the first part is there. */
  private begun: Promise<void> | undefined;
  private making: Promise<void> | undefined;
  private madeAt = 0;
  private tookMs = Number.POSITIVE_INFINITY;
  /** What was found last, for the pages after the first. */
  private found: { readonly list: FileList; readonly query: string; readonly starts: readonly number[] } | undefined;
  private asking = 0;
  private stop = new AbortController();
  private unasked: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly folder: string, private readonly containment: VcsContainmentOptions) {}

  async find(wanted: WantedFiles, signal: AbortSignal | undefined): Promise<FoundFiles> {
    this.asking += 1;
    clearTimeout(this.unasked);
    try {
      return await this.answer(wanted, signal);
    } finally {
      this.asking -= 1;
      if (this.asking === 0 && this.making) {
        this.unasked = setTimeout(() => this.stop.abort(), UNASKED_MS);
        unrefTimer(this.unasked);
      }
    }
  }

  private async answer({ query, offset, limit, wait }: WantedFiles, signal: AbortSignal | undefined): Promise<FoundFiles> {
    const age = (): number => (performance.now() - this.madeAt) / Math.max(1, this.tookMs);
    // Nobody asked for a while, so it is about to end.
    if (this.making && this.stop.signal.aborted) await orAborted(this.making, signal);
    // Looking through a large project all the time would slow down everything else.
    if (!this.making && offset === 0 && (!this.isWhole || (!wait && age() > 10))) this.make();
    if (this.making && (wait || this.tookMs <= UNNOTICED_MS)) await orAborted(this.making, signal);
    if (!this.list && this.begun) await orAborted(this.begun, signal);
    let { names, starts } = await this.search(query, signal);
    // It may be newer than the list, unless that was made just now.
    if (starts.length === 0 && !this.making && !wait && age() > 0.1) {
      this.make();
      if (this.making && this.tookMs <= UNNOTICED_MS) {
        await orAborted(this.making, signal);
        ({ names, starts } = await this.search(query, signal));
      }
    }
    const files: string[] = [];
    let next = offset;
    while (files.length < limit && next < starts.length) {
      signal?.throwIfAborted();
      const some = starts.slice(next, next + limit - files.length).map((start) => names.slice(start, names.indexOf('\0', start)));
      next += some.length;
      const isThere = await Promise.all(some.map((path) => this.isThere(path)));
      files.push(...some.filter((_, i) => isThere[i]));
    }
    return { files, total: starts.length, ...(next < starts.length ? { next } : {}), isListing: this.making !== undefined };
  }

  /** What was deleted since is left out, and so are links, which are not followed. */
  private async isThere(path: string): Promise<boolean> {
    const place = join(this.folder, path);
    const stats = await lstat(place).catch(() => undefined);
    return path.endsWith('/') ? stats?.isDirectory() === true : stats?.isFile() === true && !removeIfUnfinished(place);
  }

  /** `starts` are the places in `names` where the paths begin that were found. */
  private async search(query: string, signal: AbortSignal | undefined): Promise<{ readonly names: string; readonly starts: readonly number[] }> {
    if (this.problem !== undefined) throw this.problem;
    const { list, found } = this;
    if (!list) return { names: '', starts: [] };
    if (found?.list === list && found.query === query) return { names: list.names, starts: found.starts };
    let starts = await searchList(list, query, signal);
    // macOS often writes `ü` as two signs in the name of a file.
    for (const form of ['NFD', 'NFC']) {
      if (starts.length === 0 && query.normalize(form) !== query) starts = await searchList(list, query.normalize(form), signal);
    }
    this.found = { list, query, starts };
    return { names: list.names, starts };
  }

  /** Makes the list anew. The one before stays until the new one is whole; without one, its parts are there as they come. */
  private make(): void {
    const stop = new AbortController();
    this.stop = stop;
    this.problem = undefined;
    const parts: string[] = [];
    let size = 0;
    let shownSize = this.isWhole ? Number.POSITIVE_INFINITY : this.list?.names.length ?? 0;
    let shown = Promise.resolve();
    const { promise: begun, resolve: begin } = Promise.withResolvers<void>();
    this.begun = begun;
    const show = (): Promise<void> => {
      shownSize = size;
      const files = `\0${parts.join('')}`;
      shown = shown.then(async () => { this.list = await listOf(files); });
      return shown;
    };
    const onPart = (names: string): void => {
      parts.push(names);
      size += names.length;
      // Each time it is twice as long, so that this stays a small part of the work.
      if (size > 2 * shownSize) void show().then(begin);
    };
    const listAll = async (): Promise<void> => {
      const options = { ...this.containment, signal: stop.signal };
      const isKnownToGit = await listFilesWithGit(this.folder, onPart, options).catch((err: unknown) => {
        stop.signal.throwIfAborted();
        console.warn(`[files] The files of ${this.folder} are looked up without Git: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      });
      if (isKnownToGit) return;
      parts.length = 0;
      size = 0;
      let names: string[] = [];
      const handOn = (): void => {
        if (names.length > 0) onPart(`${names.join('\0')}\0`);
        names = [];
      };
      for await (const path of allFilesIn(this.folder, stop.signal)) if (names.push(path) >= TOGETHER) handOn();
      handOn();
    };
    const startedAt = performance.now();
    this.making = (async () => {
      try {
        await listAll();
        await show();
        this.isWhole = true;
        this.tookMs = performance.now() - startedAt;
      } catch (err) {
        await shown;
        if (!stop.signal.aborted) [this.problem, this.isWhole] = [err, false];
      } finally {
        this.madeAt = performance.now();
        this.making = undefined;
        begin();
      }
    })();
  }
}

/** Finds the files of projects by a part of their path, while somebody types it. */
export class ProjectFiles {
  private readonly folders = new Map<string, { readonly listed: ListedFolder; forget?: ReturnType<typeof setTimeout> | undefined }>();

  constructor(private readonly containment: VcsContainmentOptions) {}

  async find(folder: string, wanted: WantedFiles, signal: AbortSignal | undefined): Promise<FoundFiles> {
    const known = this.folders.get(folder) ?? { listed: new ListedFolder(folder, this.containment) };
    this.folders.set(folder, known);
    clearTimeout(known.forget);
    known.forget = setTimeout(() => this.folders.delete(folder), KEEP_MS);
    unrefTimer(known.forget);
    return known.listed.find({ ...wanted, query: wanted.query.trim().replaceAll('\0', '') }, signal);
  }
}
