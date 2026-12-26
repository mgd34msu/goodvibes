import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const PIECES = 'email.attachments.get';

/** What a call for a file of a mail says of its opening. */
export const OF_AN_OPENING = {
  /** The name of the opening, which came with its first answer. */
  opening: z.string().min(1).optional(),
  /** The files of the mail that are shown with this press. The opening lasts until it is closed then. */
  shown: z.array(z.string().min(1)).optional(),
};

const CALL = z.object({ attachmentId: z.string(), offset: z.number().optional(), ...OF_AN_OPENING });
type Call = z.infer<typeof CALL>;

interface Opening {
  readonly holder: string;
  /** For each file where its next piece begins. Undefined when the whole file was given. */
  readonly files: Map<string, number | undefined>;
  /** What is shown stays open after its last piece: its pages are still asked for. */
  readonly isShown: boolean;
}

/**
 * Where a passkey is needed, a person confirms with it once that a file of a mail is opened. The rest of it follows
 * without: the next pieces of a large file, the pages of a PDF, the other pictures of the mail. An opening has a name
 * that can't be guessed, and it counts only for the device that has opened it.
 */
export class FileOpenings {
  private readonly all = new Map<string, Opening>();

  constructor(
    /** The device whose call is being worked on. */
    private readonly device: () => string,
    /** Those of `others` that came with the same mail. */
    private readonly ofSameMail: (attachmentId: string, others: readonly string[]) => readonly string[],
  ) {}

  private find({ attachmentId, opening }: Call, holder: string): Opening | undefined {
    const found = opening === undefined ? undefined : this.all.get(opening);
    return found?.holder === holder && found.files.has(attachmentId) ? found : undefined;
  }

  /** Whether a call only goes on with what `holder` has opened. */
  covers(method: string, params: unknown, holder: string): boolean {
    const call = CALL.safeParse(params).data;
    const found = call && this.find(call, holder);
    if (!found) return false;
    if (method !== PIECES) return true;
    const next = found.files.get(call.attachmentId);
    return next !== undefined && (call.offset ?? 0) <= next;
  }

  /** Notes what a call was given. The answer names the opening when the call began one. */
  given(call: Call, piece?: { readonly next: number | undefined }): { readonly opening?: string } {
    const holder = this.device();
    const { attachmentId, shown } = call;
    const known = this.find(call, holder);
    if (known) {
      if (piece) known.files.set(attachmentId, piece.next);
      if (!known.isShown && piece?.next === undefined) this.all.delete(call.opening!);
      return {};
    }
    if (shown === undefined && piece?.next === undefined) return {};
    const opening = randomUUID();
    const files = new Map<string, number | undefined>(this.ofSameMail(attachmentId, shown ?? []).map((id) => [id, 0]));
    this.all.set(opening, { holder, files: files.set(attachmentId, piece ? piece.next : 0), isShown: shown !== undefined });
    return { opening };
  }

  close(opening: string): boolean {
    return this.all.get(opening)?.holder === this.device() && this.all.delete(opening);
  }

  /** For devices that were signed out or removed. */
  forget(isGone: (holder: string) => boolean): void {
    for (const [name, { holder }] of this.all) if (isGone(holder)) this.all.delete(name);
  }
}
