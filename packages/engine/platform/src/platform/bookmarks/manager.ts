import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';

/**
 * BookmarkEntry - Metadata for a saved bookmark.
 */
export interface BookmarkEntry {
  /** Stable key identifying the block (e.g. 'msg_3_code_1'). */
  key: string;
  /** Human-readable label (block type + short excerpt). */
  label: string;
  /** Timestamp when bookmarked. */
  timestamp: number;
}

/**
 * BookmarkManager - Tracks bookmarked blocks and saves block content to disk.
 *
 * Bookmarks are stored in memory for the session. Saved block content is
 * written to the configured bookmarks directory.
 */
/**
 * The file name part a saved bookmark's label becomes: lowercase, runs of
 * characters outside [a-z0-9_-] as one hyphen, no leading or trailing hyphen,
 * at most 40 characters, `block` when nothing is left. A saved file is named
 * `<timestamp>-<slug>.txt`, with a 19 character timestamp.
 */
export function bookmarkFileSlug(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|(?<!-)-+$/g, '')
    .slice(0, 40) || 'block';
}

export class BookmarkManager {
  private bookmarks = new Map<string, BookmarkEntry>();
  /**
   * The file each block was saved to, by the block's key: the name saveToFile
   * returned, which is the saved block's identity. A label is not one (two
   * blocks can share it, and its slug is cut and lossy).
   */
  private readonly savedFiles = new Map<string, string>();
  private saveDir: string;

  constructor(baseDir: string) {
    this.saveDir = baseDir;
  }

  /**
   * toggle - Toggle bookmark state for a block key.
   * Returns the new state: true = bookmarked, false = removed.
   */
  public toggle(key: string, label?: string): boolean {
    if (this.bookmarks.has(key)) {
      this.bookmarks.delete(key);
      return false;
    } else {
      this.bookmarks.set(key, {
        key,
        label: label ?? key,
        timestamp: Date.now(),
      });
      return true;
    }
  }

  /**
   * isBookmarked - Check if a block key is bookmarked.
   */
  public isBookmarked(key: string): boolean {
    return this.bookmarks.has(key);
  }

  /**
   * list - Return all current bookmarks sorted by timestamp.
   */
  public list(): BookmarkEntry[] {
    return Array.from(this.bookmarks.values()).sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * clear - Remove all bookmarks.
   */
  public clear(): void {
    this.bookmarks.clear();
  }

  /**
   * saveToFile - Write block content to a file in the bookmarks directory.
   * Returns the file path on success, or throws on failure.
   */
  public saveToFile(content: string, label: string, key?: string): string {
    mkdirSync(this.saveDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const base = `${timestamp}-${bookmarkFileSlug(label)}`;
    // Same label (or same slug) in the same second: never overwrite the earlier block.
    for (let n = 0; ; n += 1) {
      const filePath = join(this.saveDir, `${base}${n === 0 ? '' : `-${n}`}.txt`);
      try {
        writeFileSync(filePath, content, { encoding: 'utf-8', flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw err;
      }
      logger.debug('BookmarkManager: saved block content', { filePath });
      if (key !== undefined) this.savedFiles.set(key, filePath.slice(join(this.saveDir, '').length));
      return filePath;
    }
  }

  /** The file name the block with `key` was last saved to in this session, or undefined when it was not saved. */
  public savedFileFor(key: string): string | undefined {
    return this.savedFiles.get(key);
  }

  /**
   * listSavedFiles - List all previously saved block content files.
   */
  public listSavedFiles(): string[] {
    if (!existsSync(this.saveDir)) return [];
    try {
      return readdirSync(this.saveDir)
        .filter(f => f.endsWith('.txt'))
        .map(f => join(this.saveDir, f))
        .sort();
    } catch (err) {
      logger.warn('BookmarkManager: failed to list saved files', { dir: this.saveDir, error: summarizeError(err) });
      return [];
    }
  }

  /**
   * loadSavedFile - Read a previously saved block content file by name.
   */
  public loadSavedFile(name: string): string | null {
    const sanitized = name.endsWith('.txt') ? name : `${name}.txt`;
    const resolved = resolve(join(this.saveDir, sanitized));
    if (!resolved.startsWith(resolve(this.saveDir) + '/') && resolved !== resolve(this.saveDir)) {
      throw new Error('Invalid bookmark name');
    }
    const filePath = resolved;
    if (!existsSync(filePath)) return null;
    try {
      return readFileSync(filePath, 'utf-8');
    } catch (err) {
      logger.warn('BookmarkManager: failed to read saved file', { filePath, error: summarizeError(err) });
      return null;
    }
  }
}
