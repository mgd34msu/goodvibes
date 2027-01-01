/** Keeps the images pasted into messages that were not sent yet, for when the app starts again. */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AttachmentRecordSchema } from '@goodvibes/contracts';
import { privateFile, remove, type Steps } from '../async-file-writer.ts';
import { readRegularPrivateFile } from '../private-state-file.ts';
import type { ComposerDraft, PasteBlock } from './composer.ts';

/** Also of other files, which a message has that is sent again. */
const IMAGE_TOKENS = /\[(?:Image|File) #\d+\] ?/g;

/** `text` without the places of its pasted images, or of those that `isGone` names. */
export const withoutImages = (text: string, isGone: (token: string) => boolean = () => true): string =>
  text.replace(IMAGE_TOKENS, (token) => (isGone(token.trimEnd()) ? '' : token));

const imagesIn = ({ text, pasteBlocks }: ComposerDraft): readonly PasteBlock[] =>
  pasteBlocks.filter(({ image, token }) => image && text.includes(token));

/** A pasted image as it was written down. */
export function readImageBlock(value: unknown): PasteBlock | undefined {
  const { token, image } = (value ?? {}) as Record<string, unknown>;
  const pasted = AttachmentRecordSchema.safeParse(image);
  return typeof token === 'string' && pasted.success ? { token, content: token, image: pasted.data } : undefined;
}

export class DraftImages {
  /** What the file of each session holds, as far as this app wrote or read it. */
  private readonly kept = new Map<string, readonly PasteBlock[]>();

  constructor(private readonly folder: string) {}

  /** Keeps the images of a draft. `sessionIds` are the sessions with a draft; what is kept of others goes. */
  *save(sessionId: string, draft: ComposerDraft, sessionIds: () => readonly string[]): Steps {
    const images = imagesIn(draft);
    const before = this.kept.get(sessionId);
    if (before && before.length === images.length && before.every((block, i) => block === images[i])) return;
    this.kept.delete(sessionId);
    const own = join(this.folder, this.fileOf(sessionId));
    if (images.length === 0) {
      yield* remove(own);
    } else {
      yield* privateFile(own, JSON.stringify(images), 'unsent images');
      // Another window notes its draft first, and then its images.
      const all = readdirSync(this.folder);
      const files = new Set(sessionIds().map((id) => this.fileOf(id)));
      for (const file of all) if (file.endsWith('.json') && !files.has(file)) yield* remove(join(this.folder, file));
    }
    this.kept.set(sessionId, images);
  }

  /** For a deleted session. */
  forget(sessionId: string): Steps {
    this.kept.delete(sessionId);
    return remove(join(this.folder, this.fileOf(sessionId)));
  }

  /** A draft as it was left, with the images that are in its text. */
  load(sessionId: string, text: string): ComposerDraft {
    const pasteBlocks = text.search(IMAGE_TOKENS) < 0 ? [] : this.read(sessionId);
    if (pasteBlocks.length > 0) this.kept.set(sessionId, pasteBlocks);
    const shown = withoutImages(text, (token) => !pasteBlocks.some((block) => block.token === token));
    return { text: shown, cursor: shown.length, pasteBlocks };
  }

  private read(sessionId: string): readonly PasteBlock[] {
    const raw = readRegularPrivateFile(join(this.folder, this.fileOf(sessionId)));
    try {
      const blocks: unknown = raw === null ? [] : JSON.parse(raw);
      return !Array.isArray(blocks) ? [] : blocks.flatMap((block) => readImageBlock(block) ?? []);
    } catch {
      return [];
    }
  }

  private fileOf(sessionId: string): string {
    return `${encodeURIComponent(sessionId)}.json`;
  }
}
