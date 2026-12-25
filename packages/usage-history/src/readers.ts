/** What a reader of a program's records does, and the part that all records in lines share. */
import type { UsageEntry } from './entry.ts';
import { filesBelow, goesOnFrom, isPacked, packedLines, readLines, type LinePlace, type RecordFile } from './record-files.ts';
import type { FileProgress, UsageStore } from './store.ts';

/** Keeps what was found so far, and how far that is. */
export type SaveProgress = (entries: readonly UsageEntry[], progress: FileProgress) => void;

export interface RecordReader {
  /** Raised when the same records give other entries, so that they are read again. */
  readonly version: number;
  /** The files or databases below the folder of a program. */
  files(root: string): Promise<readonly RecordFile[]>;
  /** Groups of files that have to be read one group after the other. */
  inOrder?(files: readonly RecordFile[], known: ReadonlySet<string>, store: UsageStore): Promise<readonly RecordFile[][]>;
  /** Reads what is new in a file since `known`. */
  read(file: RecordFile, known: FileProgress | undefined, store: UsageStore, save: SaveProgress): Promise<void>;
}

export interface LineParser {
  /** The requests in a line. Throws when the line makes no sense. */
  read(line: Buffer): readonly UsageEntry[];
  /** The requests held back until now, before everything found so far is stored. */
  release?(): readonly UsageEntry[];
  /** What has to be known to go on with the next line. */
  state(): string;
}

export interface LineReader extends Pick<RecordReader, 'version' | 'inOrder'> {
  folders(root: string): readonly string[];
  isRecord(name: string): boolean;
  /** `onGap` is told when something between two requests seems to be missing. */
  parser(path: string, state: string, store: UsageStore, onGap: () => void): LineParser;
}

const NO_BYTES = new Uint8Array();
/** How many entries are held before they are put on disk. */
const HELD_ENTRIES = 2_000;

export function progressOf(
  file: RecordFile,
  reader: number,
  more: Partial<Pick<FileProgress, 'size' | 'offset' | 'tail' | 'state' | 'unreadLines' | 'problem'>>,
): FileProgress {
  const { size, changedAt, inode } = file;
  return { size, changedAt, inode, reader, offset: 0, tail: NO_BYTES, state: '', unreadLines: 0, ...more };
}

export function lineRecords(lines: LineReader): RecordReader {
  return {
    version: lines.version,
    ...(lines.inOrder ? { inOrder: lines.inOrder } : {}),
    files: async (root) => {
      const found = await Promise.all(lines.folders(root).map((folder) => filesBelow(folder, lines.isRecord)));
      return found.flat();
    },
    read: async (file, known, store, save) => {
      const isAppended = known !== undefined && known.reader === lines.version && known.inode === file.inode
        && known.offset <= file.size && !isPacked(file.path) && await goesOnFrom(file.path, known);
      let unreadLines = isAppended ? known.unreadLines : 0;
      const parser = lines.parser(file.path, isAppended ? known.state : '', store, () => { unreadLines += 1; });
      let entries: UsageEntry[] = [];
      const onLine = (line: Buffer): void => {
        try {
          entries.push(...parser.read(line));
        } catch {
          unreadLines += 1;
        }
      };
      const saveUpTo = (place: LinePlace, isWhole: boolean): void => {
        entries.push(...parser.release?.() ?? []);
        // With the smaller size a file that was only read in part is opened again.
        save(entries, progressOf(file, lines.version, {
          ...place, state: parser.state(), unreadLines, ...(isWhole ? {} : { size: place.offset }),
        }));
        entries = [];
      };
      let place: LinePlace = isAppended ? known : { offset: 0, tail: NO_BYTES };
      if (isPacked(file.path)) {
        for (const line of await packedLines(file.path)) onLine(line);
      } else {
        await readLines(file.path, place.offset, onLine, (reached) => {
          place = reached;
          if (entries.length >= HELD_ENTRIES) saveUpTo(place, false);
        });
      }
      saveUpTo({ offset: place.offset, tail: place.tail }, true);
    },
  };
}
