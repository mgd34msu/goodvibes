/**
 * The files that pages in the browser download. They are saved in a folder of GoodVibes, one for each chat, the agent hears
 * of them with its next step, and the user finds them beside the page. The browser tells of downloads only who has asked
 * for that, for as long as they are connected, so one connection to it stays.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { fileSizeText, noRoomFor, unrefTimer, type ToolFile } from '@goodvibes/contracts';
import type { BrowserDownload, DownloadPiece } from '@goodvibes/contracts/browser-view';
import { freeSpaceIn, isDiskFull, SILENCE_MS, whyDiskFull, withinLimit } from '@goodvibes/sandbox';
import { CdpSessionClient } from './cdp-client.ts';
import type { WaitFor } from './document-requests.ts';

/** A disk takes names up to 255 bytes, and a number may have to go into this one. */
const MAX_NAME_BYTES = 240;
/** What is longer than this after the last dot says nothing of the kind of file. */
const MAX_ENDING_CHARS = 20;
/** The windows that show it hear no more often how far a download is. */
const TELLS_EVERY_MS = 1_000;
/** So many frames are remembered with their chats. One that is still there and was forgotten is found among the open pages. */
const MAX_FRAMES = 4_096;
/** A multiple of three, so that the base64 of the pieces is that of the file when they are put together. */
const PIECE_BYTES = 1536 * 1024;

const BROKE_OFF = 'The download broke off before the whole file was here.';
const BROWSER_ENDED = 'The browser ended before the whole file was here.';

/** The address leads to a file, which the browser downloads instead of showing a page. */
export class FileInsteadError extends Error {
  constructor() {
    super('This address leads to a file, not to a page.');
    this.name = 'FileInsteadError';
  }
}

export interface DownloadFolders {
  /** Where the browser writes them while they arrive. What is left in it from before goes. */
  readonly arriving: string;
  /** Where those of a chat stay. The empty name stands for the pages that belong to none. */
  readonly of: (chat: string) => string;
}

export interface DownloadCalls {
  /** The chat of an open page with this frame. */
  readonly chatOf: (frameId: string) => string | undefined;
  /** The user has the browser of this chat. */
  readonly isUsers: (chat: string) => boolean;
  /** One has begun in this frame, from this address. */
  readonly onBegun: (chat: string, frameId: string, address: string, name: string) => void;
  /** What `list` gives for the chat is different, if only in how far something has come. */
  readonly onChanged: (chat: string, isOnlyFurther: boolean) => void;
}

interface Download {
  readonly id: string;
  /** What the browser calls it. Missing for one that was here before GoodVibes started. */
  readonly guid?: string | undefined;
  readonly chat: string;
  readonly frameId?: string | undefined;
  readonly begunAt: number;
  /** It began while the user had the browser. */
  readonly isUsers: boolean;
  name: string;
  sizeBytes: number;
  ofBytes?: number | undefined;
  isArriving: boolean;
  /** When something of it came last. */
  cameAt: number;
  /** Where it is. */
  path?: string | undefined;
  problem?: string | undefined;
  /** The agent has heard what came of it. */
  isTold: boolean;
}

/** What the agent is told of the files that came since its last step. */
export interface DownloadNews {
  readonly text: string;
  readonly files: readonly ToolFile[];
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const bytes = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);

/** The name a file gets: that of the site, without what would lead to another folder, and with a number when there is one already. */
function nameFor(suggested: string, number: number): string {
  const plain = suggested.replace(/[/\\\p{Cc}]/gu, '_').replace(/^\.+$/, '_') || 'file';
  const { name, ext } = parse(plain);
  const ending = ext.length > MAX_ENDING_CHARS ? '' : ext;
  const stem = [...(ending === '' ? plain : name)];
  const after = `${number > 1 ? ` (${number})` : ''}${ending}`;
  while (Buffer.byteLength(`${stem.join('')}${after}`) > MAX_NAME_BYTES) stem.pop();
  return `${stem.join('')}${after}`;
}

/** The chats can be kept on another drive than what arrives. */
async function move(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await copyFile(from, to);
    await rm(from, { force: true });
  }
}

const howFar = ({ sizeBytes, ofBytes }: Download): string => (ofBytes === undefined ? `${fileSizeText(sizeBytes)} so far` : `${fileSizeText(sizeBytes)} of ${fileSizeText(ofBytes)}`);
const whyOf = (err: unknown): string => {
  const why = err instanceof Error ? err.message : String(err);
  return /[.!?]$/.test(why) ? why : `${why}.`;
};

export class PageDownloads {
  private ownFolders?: DownloadFolders | undefined;
  private browser?: { readonly wsUrl: string; readonly isOwn: boolean; readonly cdp: CdpSessionClient; readonly isReady: Promise<void> } | undefined;
  private readonly byGuid = new Map<string, Download>();
  /** Of which nobody knows yet on which page they are. */
  private readonly unclaimed = new Map<string, Record<string, unknown>>();
  /** For each chat, the newest first. */
  private readonly lists = new Map<string, Download[]>();
  private readonly frames = new Map<string, string>();
  private readonly waiting = new Set<() => void>();
  private readonly toTell = new Map<string, ReturnType<typeof setTimeout>>();
  /** For each chat, what the user has stopped that the agent had begun and hasn't heard of yet. */
  private readonly stopped = new Map<string, readonly string[]>();

  /** Without folders they go to one for temporary files. */
  constructor(private readonly given: DownloadFolders | undefined, private readonly calls: DownloadCalls) {
    if (given && existsSync(given.arriving)) rmSync(given.arriving, { recursive: true, force: true });
  }

  private get folders(): DownloadFolders {
    if (this.given) return this.given;
    if (!this.ownFolders) {
      const root = mkdtempSync(join(tmpdir(), 'goodvibes-downloads-'));
      this.ownFolders = { arriving: join(root, 'arriving'), of: (chat) => join(root, 'chats', chat || 'none') };
    }
    return this.ownFolders;
  }

  /**
   * Has the browser at this address tell of its downloads, and the service's own one save them here. One that the user has
   * started saves them where it always does. To be awaited before a page is opened in it.
   */
  follow(wsUrl: string, isOwn: boolean): Promise<void> {
    if (this.browser?.wsUrl === wsUrl && !this.browser.cdp.isClosed()) return this.browser.isReady;
    this.leaveBrowser();
    const cdp = new CdpSessionClient(wsUrl, { onUnexpectedClose: () => { if (this.browser?.cdp === cdp) this.leaveBrowser(); } });
    cdp.onEvent('Browser.downloadWillBegin', (params) => this.begun(params, isOwn));
    cdp.onEvent('Browser.downloadProgress', (params) => this.progressed(params, isOwn));
    const isReady = (async () => {
      await cdp.connect();
      if (isOwn) mkdirSync(this.folders.arriving, { recursive: true, mode: 0o700 });
      await cdp.sendRoot('Browser.setDownloadBehavior', isOwn
        ? { behavior: 'allowAndName', downloadPath: this.folders.arriving, eventsEnabled: true }
        : { behavior: 'default', eventsEnabled: true });
    })();
    this.browser = { wsUrl, isOwn, cdp, isReady };
    isReady.catch(() => { if (this.browser?.cdp === cdp) this.leaveBrowser(); });
    return isReady;
  }

  private leaveBrowser(): void {
    const { browser } = this;
    this.browser = undefined;
    this.unclaimed.clear();
    this.frames.clear();
    browser?.cdp.close();
    for (const download of [...this.byGuid.values()]) this.failed(download, BROWSER_ENDED);
  }

  /** A frame or a tab is part of a page of this chat. When that is only likely, it doesn't count against what is known. */
  belongs(frameId: string, chat: string, isSure = true): void {
    if (!isSure && this.frames.has(frameId)) return;
    this.frames.delete(frameId);
    this.frames.set(frameId, chat);
    if (this.frames.size > MAX_FRAMES) for (const [oldest] of this.frames) {
      this.frames.delete(oldest);
      break;
    }
  }

  /** `unknown` is the chat for one whose page can't be found. */
  private begun(params: Record<string, unknown>, isOwn: boolean, unknown?: string): void {
    const [guid, frameId, address] = [text(params['guid']), text(params['frameId']), text(params['url'])];
    const chat = this.frames.get(frameId) ?? this.calls.chatOf(frameId) ?? unknown;
    if (chat === undefined) {
      this.unclaimed.set(guid, params);
      return;
    }
    this.unclaimed.delete(guid);
    const now = performance.now();
    const download: Download = {
      id: randomUUID(), guid, chat, frameId, name: nameFor(text(params['suggestedFilename']), 1), begunAt: now, cameAt: now,
      isUsers: this.calls.isUsers(chat), sizeBytes: 0, isArriving: true, isTold: false,
    };
    this.byGuid.set(guid, download);
    this.listOf(chat).unshift(download);
    this.calls.onBegun(chat, frameId, address, download.name);
    this.changed(chat);
    if (isOwn) this.stopWithoutRoom(download);
  }

  private progressed(params: Record<string, unknown>, isOwn: boolean): void {
    const guid = text(params['guid']);
    const state = params['state'];
    const unclaimed = this.unclaimed.get(guid);
    // In a browser that the user has started it can be their own. In this one every page is the service's.
    if (unclaimed) this.begun(unclaimed, isOwn, isOwn && state === 'completed' ? '' : undefined);
    const download = this.byGuid.get(guid);
    if (!download) {
      if (isOwn && state !== 'inProgress') void this.removeArriving(guid);
      if (state !== 'inProgress') this.unclaimed.delete(guid);
      return;
    }
    const [sizeBytes, ofBytes] = [bytes(params['receivedBytes']), bytes(params['totalBytes'])];
    if (sizeBytes > download.sizeBytes) download.cameAt = performance.now();
    download.sizeBytes = sizeBytes;
    download.ofBytes = ofBytes > 0 ? ofBytes : undefined;
    if (state === 'canceled') this.failed(download, BROKE_OFF);
    else if (state === 'completed') {
      // It is whole, whatever happens to the browser while it is put in its place.
      this.byGuid.delete(guid);
      void this.arrived(download, guid, isOwn ? join(this.folders.arriving, guid) : text(params['filePath']), isOwn);
    } else {
      this.changedSoon(download.chat);
      if (isOwn) this.stopWithoutRoom(download);
    }
  }

  /** One that never ends must not fill the disk either: it may only take up as much as it leaves free. */
  private stopWithoutRoom(download: Download): void {
    const free = freeSpaceIn(this.folders.arriving);
    const needed = download.ofBytes === undefined ? download.sizeBytes : download.ofBytes - download.sizeBytes;
    if (free === undefined || needed <= free || !download.isArriving) return;
    this.cancel(download);
    this.failed(download, whyOf(noRoomFor(download.name, download.ofBytes ?? download.sizeBytes, free)));
  }

  private cancel({ guid }: Download): void {
    void this.browser?.cdp.sendRoot('Browser.cancelDownload', { guid }).catch(() => {});
  }

  private failed(download: Download, problem: string): void {
    if (!download.isArriving) return;
    download.problem = problem;
    this.ended(download);
    if (download.guid !== undefined) void this.removeArriving(download.guid);
  }

  private ended(download: Download): void {
    download.isArriving = false;
    if (download.guid !== undefined) this.byGuid.delete(download.guid);
    this.changed(download.chat);
  }

  private async removeArriving(guid: string): Promise<void> {
    if (!/^[\w-]+$/.test(guid)) return;
    const path = join(this.folders.arriving, guid);
    await Promise.all([rm(path, { force: true }), rm(`${path}.crdownload`, { force: true })]).catch(() => {});
  }

  private isListed({ id, chat }: Download): boolean {
    return this.lists.get(chat)?.some((each) => each.id === id) === true;
  }

  private async arrived(download: Download, guid: string, from: string, isOwn: boolean): Promise<void> {
    const folder = this.folders.of(download.chat);
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const { path, name } = await PageDownloads.place(folder, download.name);
      try {
        await (isOwn ? move(from, path) : copyFile(from, path));
        await chmod(path, 0o600);
        download.sizeBytes = (await stat(path)).size;
      } catch (err) {
        await rm(path, { force: true });
        if (!isOwn && !existsSync(from)) throw new Error(`The browser has saved it on the computer it runs on${from === '' ? '' : `, as "${from}"`}.`, { cause: err });
        throw err;
      }
      // The chat was deleted meanwhile, or the user has no use for the file.
      if (!this.isListed(download)) {
        await rm(path, { force: true });
        return;
      }
      download.name = name;
      download.path = path;
      download.ofBytes = undefined;
    } catch (err) {
      download.problem = isDiskFull(err) ? `It could not be saved: ${whyDiskFull(err, folder, download.sizeBytes)}.` : whyOf(err);
      if (isOwn) await this.removeArriving(guid);
    }
    this.ended(download);
  }

  /** A name in the folder that is still free, and that no other download gets from then on. */
  private static async place(folder: string, suggested: string): Promise<{ readonly path: string; readonly name: string }> {
    for (let number = 1; ; number += 1) {
      const name = nameFor(suggested, number);
      const path = join(folder, name);
      try {
        await (await open(path, 'wx', 0o600)).close();
        return { path, name };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  }

  /** With what was here before GoodVibes started. */
  private listOf(chat: string): Download[] {
    const known = this.lists.get(chat);
    if (known) return known;
    const list: Download[] = [];
    this.lists.set(chat, list);
    const folder = this.given?.of(chat);
    if (folder === undefined || !existsSync(folder)) return list;
    const files = readdirSync(folder).flatMap((name) => {
      const path = join(folder, name);
      const file = statSync(path, { throwIfNoEntry: false });
      return file?.isFile() ? [{ name, path, sizeBytes: file.size, at: file.mtimeMs }] : [];
    });
    list.push(...files.sort((a, b) => b.at - a.at).map(({ name, path, sizeBytes }) => ({
      id: randomUUID(), chat, begunAt: 0, cameAt: 0, isUsers: false, name, path, sizeBytes, isArriving: false, isTold: true,
    })));
    return list;
  }

  private changed(chat: string, isOnlyFurther = false): void {
    clearTimeout(this.toTell.get(chat));
    this.toTell.delete(chat);
    for (const look of [...this.waiting]) look();
    this.calls.onChanged(chat, isOnlyFurther);
  }

  private changedSoon(chat: string): void {
    if (this.toTell.has(chat)) return;
    const timer = setTimeout(() => this.changed(chat, true), TELLS_EVERY_MS);
    unrefTimer(timer);
    this.toTell.set(chat, timer);
  }

  /** What a window shows beside the page. */
  list(chat: string): readonly BrowserDownload[] {
    return this.listOf(chat).map(({ id, name, sizeBytes, ofBytes, isArriving, problem }) => ({
      id, name, sizeBytes,
      ...(isArriving ? { isArriving } : {}),
      ...(isArriving && ofBytes !== undefined ? { ofBytes } : {}),
      ...(problem === undefined ? {} : { problem }),
    }));
  }

  /**
   * Waits until nothing arrives any more for this chat. Without `until` it goes on for as long as something still comes, and
   * `onProgress` hears how far it is.
   */
  async settled(chat: string, { since = 0, until, stop, onProgress }: WaitFor & { readonly onProgress?: ((said: string) => void) | undefined }): Promise<void> {
    let said = '';
    for (;;) {
      const open = this.listOf(chat).filter(({ isArriving, begunAt }) => isArriving && begunAt >= since);
      const left = (until ?? Math.max(...open.map(({ cameAt }) => cameAt)) + SILENCE_MS) - performance.now();
      if (open.length === 0 || left <= 0) break;
      const now = open.map((each) => `Downloading "${each.name}", ${howFar(each)}`).join('; ');
      if (now !== said) onProgress?.(now);
      said = now;
      await this.untilNews(left, stop);
    }
    if (said !== '') onProgress?.('');
  }

  /** Waits until something has changed for any chat, and not longer than that. */
  private async untilNews(ms: number, stop: AbortSignal | undefined): Promise<void> {
    let look: () => void = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isNew = new Promise<void>((resolve) => {
      look = resolve;
      this.waiting.add(look);
      timer = setTimeout(resolve, ms);
      unrefTimer(timer);
    });
    try {
      await withinLimit(isNew, stop);
    } finally {
      clearTimeout(timer);
      this.waiting.delete(look);
    }
  }

  /** Waits until the browser tells of the download in this frame. It does so a moment after the page has heard of it. */
  async begunIn(frameId: string, until: number, stop?: AbortSignal): Promise<void> {
    for (;;) {
      const left = until - performance.now();
      if (!this.browser || left <= 0 || [...this.lists.values()].some((list) => list.some((each) => each.frameId === frameId))) return;
      await this.untilNews(left, stop);
    }
  }

  /**
   * What the agent hasn't heard yet. `keep` adds a file to the conversation, and says where the agent finds it there. With a
   * page open it can wait for what still comes.
   */
  async news(chat: string, hasPage: boolean, keep: ((name: string, path: string) => Promise<ToolFile & { readonly path: string }>) | undefined): Promise<DownloadNews> {
    const lines = (this.stopped.get(chat) ?? []).map((name) => `The user has stopped the download of "${name}".`);
    this.stopped.delete(chat);
    const files: ToolFile[] = [];
    for (const download of [...this.listOf(chat)].reverse()) {
      const { name, path, problem, isArriving, isUsers, sizeBytes } = download;
      if (isArriving) {
        const isSilent = performance.now() - download.cameAt >= SILENCE_MS;
        lines.push(`"${name}" is being downloaded, ${howFar(download)}.${isSilent ? ' For more than a minute nothing of it has come.' : ''} ${hasPage ? 'To wait for it, call browser_snapshot with untilDownloaded.' : 'What comes of it is told with your next step in the browser.'}`);
        continue;
      }
      if (download.isTold) continue;
      download.isTold = true;
      const began = isUsers ? `The user has downloaded "${name}"` : `Downloaded "${name}"`;
      if (path === undefined) {
        lines.push(`"${name}" was not downloaded. ${problem ?? BROKE_OFF}`);
        continue;
      }
      try {
        const file = await keep?.(name, path);
        if (file) files.push(file);
        const forReading = file ? `It is in the conversation for the user, and \`read\` takes it as "attachment:${name}". ` : '';
        lines.push(`${began} (${fileSizeText(sizeBytes)}). ${forReading}Commands find it at "${file?.path ?? path}".`);
      } catch (err) {
        lines.push(`${began} (${fileSizeText(sizeBytes)}), and the user finds it beside the page. It could not be put into the conversation: ${whyOf(err)}`);
      }
    }
    return { text: lines.map((line) => `\n${line}`).join(''), files };
  }

  /** What came of the files that began since then, for a program or the user. */
  saidOf(chat: string, since: number): string {
    return this.listOf(chat).filter(({ begunAt }) => begunAt >= since).map((download) => (
      download.isArriving ? `It is being downloaded, ${howFar(download)}.`
        : download.path === undefined ? `It was not downloaded. ${download.problem ?? BROKE_OFF}`
          : `It was downloaded to the computer GoodVibes runs on, as "${download.path}".`
    )).join(' ');
  }

  private one(chat: string, id: string): Download | undefined {
    return this.listOf(chat).find((each) => each.id === id);
  }

  /** A piece of a file, for the user to save. */
  async read(chat: string, id: string, offset: number): Promise<DownloadPiece> {
    const path = this.one(chat, id)?.path;
    if (path === undefined || !existsSync(path)) throw new Error('This file is not here any more.');
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      const length = Math.min(PIECE_BYTES, Math.max(0, size - offset));
      const { buffer, bytesRead } = await file.read(Buffer.allocUnsafe(length), 0, length, offset);
      const next = offset + bytesRead;
      return { dataBase64: buffer.toString('base64', 0, bytesRead), ...(bytesRead > 0 && next < size ? { nextOffset: next } : {}) };
    } finally {
      await file.close();
    }
  }

  /** Deletes a file, or ends its download. */
  async drop(chat: string, id: string): Promise<boolean> {
    const download = this.one(chat, id);
    if (!download) return false;
    if (download.path !== undefined) await rm(download.path, { force: true });
    if (download.isArriving) {
      this.cancel(download);
      if (!download.isUsers) this.stopped.set(chat, [...this.stopped.get(chat) ?? [], download.name]);
    }
    this.takeOff(download);
    return true;
  }

  private takeOff(download: Download): void {
    const list = this.listOf(download.chat);
    list.splice(list.indexOf(download), 1);
    if (download.isArriving) this.failed(download, BROKE_OFF);
    else this.changed(download.chat);
  }

  /** The chat is deleted, and its files with it. */
  forget(chat: string): void {
    for (const download of [...this.lists.get(chat) ?? []]) if (download.isArriving) {
      this.cancel(download);
      this.takeOff(download);
    }
    this.lists.delete(chat);
    this.stopped.delete(chat);
    clearTimeout(this.toTell.get(chat));
    this.toTell.delete(chat);
    for (const [frameId, its] of this.frames) if (its === chat) this.frames.delete(frameId);
  }

  clear(): void {
    this.leaveBrowser();
    for (const timer of this.toTell.values()) clearTimeout(timer);
    this.toTell.clear();
    this.stopped.clear();
    this.lists.clear();
    const root = this.ownFolders && join(this.ownFolders.arriving, '..');
    this.ownFolders = undefined;
    for (const folder of [this.given?.arriving, root]) if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
}
