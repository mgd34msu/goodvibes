/** The files that the user gives to a page. They come in pieces, and stay as long as the page is open: it may read them later. */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { appendFile, mkdir, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { firstChars, lastChars } from '@goodvibes/contracts';
import type { BrowserFilePiece } from '@goodvibes/contracts/browser-view';

/** A name longer than this can't be stored on most disks. Its end says what kind of file it is. */
const MAX_NAME_CHARS = 60;

/** The page sees the name, so it stays as it is, without what would lead to another folder. */
function safeName(name: string): string {
  const plain = [...name].map((each) => (/[/\\]/.test(each) || each.charCodeAt(0) < 32 ? '_' : each)).join('').replace(/^\.+$/, '_') || 'file';
  return plain.length <= MAX_NAME_CHARS ? plain : `${firstChars(plain, MAX_NAME_CHARS - 20)}${lastChars(plain, 20)}`;
}

export class FilesForPages {
  private root?: string | undefined;
  /** For each page, where its files are. */
  private readonly files = new Map<string, Map<string, string>>();

  /** Without a folder they go to the one for temporary files. What a GoodVibes that was killed has left goes first. */
  constructor(private readonly folder?: string | undefined) {
    if (folder !== undefined && existsSync(folder)) rmSync(folder, { recursive: true, force: true });
  }

  private place(): string {
    if (this.root !== undefined && existsSync(this.root)) return this.root;
    if (this.folder !== undefined) mkdirSync(this.folder, { recursive: true, mode: 0o700 });
    this.root = this.folder ?? mkdtempSync(join(tmpdir(), 'goodvibes-files-for-pages-'));
    return this.root;
  }

  async add({ pageId, fileId, name, sizeBytes, offset, dataBase64 }: BrowserFilePiece): Promise<{ readonly received: number; readonly isWhole: boolean }> {
    const files = this.files.get(pageId) ?? new Map<string, string>();
    this.files.set(pageId, files);
    let path = files.get(fileId);
    if (path === undefined) {
      const dir = join(this.place(), pageId, String(files.size));
      await mkdir(dir, { recursive: true, mode: 0o700 });
      path = join(dir, safeName(name));
      await writeFile(path, '', { mode: 0o600 });
      files.set(fileId, path);
    }
    const { size } = await stat(path);
    // A piece that is sent twice counts once.
    if (offset > size) return { received: size, isWhole: false };
    if (offset < size) await truncate(path, offset);
    const bytes = Buffer.from(dataBase64, 'base64');
    await appendFile(path, bytes);
    const received = offset + bytes.length;
    return { received, isWhole: received >= sizeBytes };
  }

  /** Where the named files are. One that is not there is left out. */
  of(pageId: string, fileIds: readonly string[]): readonly string[] {
    const files = this.files.get(pageId);
    return fileIds.flatMap((id) => files?.get(id) ?? []);
  }

  forget(pageId: string): void {
    if (!this.files.delete(pageId) || this.root === undefined) return;
    rmSync(join(this.root, pageId), { recursive: true, force: true });
  }

  clear(): void {
    this.files.clear();
    if (this.root !== undefined) rmSync(this.root, { recursive: true, force: true });
    this.root = undefined;
  }
}
