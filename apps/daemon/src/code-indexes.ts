/** The indexes for the search in the code: one for each folder that agents work in, in a file that is named after its path. */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isPathAtOrInside, realPath } from '@goodvibes/sandbox';
import {
  CodeIndexReindexScheduler,
  CodeIndexStore,
  deleteCodeIndex,
  diskOf,
  EmbeddingProviderRegistry,
  extractReindexPaths,
  folderOfCodeIndex,
  isFolderGone,
  placeBehindLinks,
  resolveMultiWorkspaceTarget,
  resolveWorkspaceRoots,
  type EmbeddingProvider,
  type MultiWorkspaceContextLike,
} from '@goodvibes/tools-core';

interface OpenIndex {
  readonly store: CodeIndexStore;
  readonly scheduler: CodeIndexReindexScheduler;
}

interface WhatIndexesNeed {
  /** Where their files are. Without, they are only kept in memory. */
  readonly place: string | undefined;
  readonly embeddingProvider: () => EmbeddingProvider;
  /** Of the projects and the chats, worktrees too. */
  readonly folders: () => Iterable<string>;
  /** When all of GoodVibes' data was put here from a backup, if it was. */
  readonly importedAt: number | undefined;
}

interface PlaceOfIndex {
  /** Without, nobody has it any more: it is from before 4.7.2, and no project and no chat is in its folder. */
  readonly folder: string | undefined;
  readonly disk: string | undefined;
}

export class CodeIndexes {
  private readonly open = new Map<string, OpenIndex>();
  /** Of each file, as far as that was looked up. */
  private readonly places = new Map<string, PlaceOfIndex>();
  private removal: Promise<void> = Promise.resolve();

  constructor(private readonly needs: WhatIndexesNeed) {}

  of(folder: string): CodeIndexStore {
    return this.openFor(folder).store;
  }

  /** After a tool has written: tells the index of every folder that the file is in, when there is one. */
  noteWrite(ctx: MultiWorkspaceContextLike, toolInput: unknown): void {
    for (const written of extractReindexPaths(toolInput)) {
      try {
        const { resolvedPath: path } = resolveMultiWorkspaceTarget(ctx, placeBehindLinks(ctx, written) ?? written);
        for (const root of resolveWorkspaceRoots(ctx).allRoots) {
          const isIn = isPathAtOrInside(path, resolve(root)) || isPathAtOrInside(path, realPath(root));
          if (isIn && (this.open.has(resolve(root)) || existsSync(this.fileOf(root)))) this.openFor(root).scheduler.notifyToolWrite({ path });
        }
      } catch {
        // It is in none of these folders.
      }
    }
  }

  setEmbeddingProvider(next: EmbeddingProvider): void {
    for (const { store } of this.open.values()) store.embeddings.register(next, true);
  }

  /** Deletes the indexes of folders that are gone, such as worktrees, and those that nobody has any more. One whose disk is only away stays. */
  removeGone(): Promise<void> {
    this.removal = this.removal.catch(() => {}).then(() => this.removeGoneNow());
    return this.removal;
  }

  close(): void {
    for (const { store, scheduler } of this.open.values()) {
      scheduler.dispose();
      store.close();
    }
    this.open.clear();
  }

  private fileOf(folder: string): string {
    const { place } = this.needs;
    return place === undefined ? ':memory:' : join(place, `${createHash('sha256').update(resolve(folder)).digest('hex').slice(0, 16)}.sqlite`);
  }

  private openFor(folder: string): OpenIndex {
    const key = resolve(folder);
    const known = this.open.get(key);
    if (known) return known;
    const store = new CodeIndexStore({ workspaceRoot: key, dbPath: this.fileOf(key), embeddings: new EmbeddingProviderRegistry(this.needs.embeddingProvider()) });
    const opened = { store, scheduler: new CodeIndexReindexScheduler(store) };
    this.open.set(key, opened);
    return opened;
  }

  private async removeGoneNow(): Promise<void> {
    const { place } = this.needs;
    if (place === undefined || !existsSync(place)) return;
    const unnamed = new Map(Array.from(this.needs.folders(), (folder) => [this.fileOf(folder), resolve(folder)]));
    for (const name of readdirSync(place).filter((one) => one.endsWith('.sqlite'))) {
      const file = join(place, name);
      const at = this.places.get(file) ?? await this.placeOf(file, unnamed.get(file));
      if (at === undefined || (at.folder !== undefined && !isFolderGone(at.folder, at.disk))) continue;
      const opened = at.folder === undefined ? undefined : this.open.get(at.folder);
      if (at.folder !== undefined) this.open.delete(at.folder);
      opened?.scheduler.dispose();
      opened?.store.close();
      // One that can't be deleted now is tried again the next time.
      await deleteCodeIndex(file).catch(() => {});
    }
  }

  /** `folder`: the one that an index which doesn't name its own was made for, as those before 4.7.2. */
  private async placeOf(file: string, folder: string | undefined): Promise<PlaceOfIndex | undefined> {
    const named = await folderOfCodeIndex(file).catch(() => undefined);
    const { importedAt } = this.needs;
    // It came with a backup, and its folder may still have to be put in its place on this computer.
    if (importedAt !== undefined && (named?.seenAt ?? 0) <= importedAt) return undefined;
    if (named?.folder !== undefined) {
      const found = { folder: named.folder, disk: named.disk };
      this.places.set(file, found);
      return found;
    }
    if (folder === undefined) {
      // A damaged one says nothing of itself, and one that was only just opened is about to.
      const isOpen = Array.from(this.open.keys()).some((one) => this.fileOf(one) === file);
      return named === undefined || isOpen ? undefined : { folder: undefined, disk: undefined };
    }
    const here = [homedir(), dirname(dirname(file))].find((one) => isPathAtOrInside(folder, one));
    return { folder, disk: here && diskOf(here) };
  }
}
