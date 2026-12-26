/** Files that are added to a mail while it is written. One comes here in pieces, and waits until a mail takes it that is sent or kept as a draft. */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { noRoomFor, type OpenedFile } from '@goodvibes/contracts';
import { freeSpaceIn } from '@goodvibes/sandbox';
import type { KeptFiles } from './kept-files.ts';
import { sanitizeMimeFilename } from './mime.ts';

/** What stands in place of its mail while a file waits for one. */
export const NO_MAIL = '';

/** A file that no mail has taken for so long is given up. */
const GIVEN_UP_AFTER_MS = 30 * 24 * 60 * 60_000;

/** What a file is by its name. How a text is written stays open, as its name does not say it. */
export const typeByName = (name: string): string => Bun.file(name.toLowerCase()).type.split(';', 1)[0]!;

export interface FilePiece {
  /** Whoever adds the file makes it up. All pieces have it, and so does the file from then on. */
  readonly fileId: string;
  readonly name: string;
  readonly sizeBytes: number;
  /** Where in the file it belongs. */
  readonly offset: number;
  readonly bytes: Uint8Array;
}

export interface ArrivedPart {
  /** How much of the file is here. The next piece begins there. */
  readonly received: number;
  readonly isWhole: boolean;
}

/** A file that is to go with a mail. Its name is for what is said when it is not here any more. */
export interface NamedFile {
  readonly id: string;
  readonly name: string;
}

/** One that is not here yet, such as a file of a project. */
export type FileElsewhere = Omit<OpenedFile, 'close'>;

export const newFileId = (): string => `att_${randomUUID().slice(0, 13)}`;

/** So much of a file is read at once. */
const READ_BYTES = 1024 * 1024;

export class AddedFiles {
  constructor(
    private readonly db: Database,
    private readonly keptFiles: KeptFiles,
    private readonly writeLarge: (write: () => void) => void = (write) => write(),
  ) {
    this.clearGivenUp();
  }

  /** Adds a piece to its file. One that is here already, or comes too early, changes nothing: the answer says where to go on. */
  addPiece({ fileId, name, sizeBytes, offset, bytes }: FilePiece): ArrivedPart {
    const known = this.db.query<{ mail: string; sizeBytes: number }, [string]>(
      'SELECT email_id AS mail, size_bytes AS sizeBytes FROM mod_email_attachments WHERE id = ?',
    ).get(fileId);
    if (known && (known.mail !== NO_MAIL || known.sizeBytes !== sizeBytes)) throw new Error(`There is another file with the id ${fileId}.`);
    if (offset + bytes.length > sizeBytes) throw new Error(`"${name}" is larger than it was said to be.`);
    const before = known ? this.keptFiles.sizeOf(fileId) : 0;
    if (offset !== before) return { received: before, isWhole: known !== null && before === sizeBytes };
    const free = freeSpaceIn(dirname(this.db.filename)) ?? Infinity;
    if (sizeBytes - before > free) throw noRoomFor(name, sizeBytes, free);
    if (!known) this.clearGivenUp();
    this.writeLarge(this.db.transaction(() => {
      if (!known) {
        const filename = sanitizeMimeFilename(name);
        this.db.query(
          `INSERT INTO mod_email_attachments (id, email_id, filename, content_type, size_bytes, content_base64, created_at)
           VALUES (?, '${NO_MAIL}', ?, ?, ?, '', ?)`,
        ).run(fileId, filename, typeByName(filename), sizeBytes, Date.now());
      }
      this.keptFiles.add(fileId, bytes, offset);
    }));
    const received = offset + bytes.length;
    return { received, isWhole: received === sizeBytes };
  }

  /** Brings those of the files here that are still somewhere else, as they are now. `brought`: their ids. */
  async bring(
    files: readonly (NamedFile | FileElsewhere)[],
    signal?: AbortSignal,
  ): Promise<{ readonly named: readonly NamedFile[]; readonly brought: readonly string[] }> {
    const named: NamedFile[] = [];
    const brought: string[] = [];
    try {
      for (const file of files) {
        if ('id' in file) {
          named.push(file);
          continue;
        }
        const { name, sizeBytes, read } = file;
        const id = newFileId();
        brought.push(id);
        for (let part: ArrivedPart = { received: 0, isWhole: false }; !part.isWhole;) {
          signal?.throwIfAborted();
          const bytes = await read(part.received, Math.min(part.received + READ_BYTES, sizeBytes));
          if (bytes.length === 0 && sizeBytes > 0) throw new Error(`"${name}" became smaller while it was read, so the mail was not sent.`);
          part = this.addPiece({ fileId: id, name, sizeBytes, offset: part.received, bytes });
        }
        named.push({ id, name });
      }
      return { named, brought };
    } catch (err) {
      this.drop(brought);
      throw err;
    }
  }

  /** For files that are not to go with a mail after all. Those that a mail has taken stay. */
  drop(fileIds: readonly string[]): void {
    const dropped = this.db.query(`DELETE FROM mod_email_attachments WHERE email_id = '${NO_MAIL}' AND id IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(fileIds));
    if (dropped.changes > 0) this.keptFiles.clear();
  }

  private clearGivenUp(): void {
    const dropped = this.db.query(`DELETE FROM mod_email_attachments WHERE email_id = '${NO_MAIL}' AND created_at < ?`)
      .run(Date.now() - GIVEN_UP_AFTER_MS);
    if (dropped.changes > 0) this.keptFiles.clear();
  }
}
