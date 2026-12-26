/** Keeps the images pasted into messages that were not sent yet, for when the app starts again. */
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { AttachmentRecordSchema } from '@goodvibes/contracts';
import { readRegularPrivateFile, writePrivateJsonAtomic } from '../private-state-file.ts';
import { foldDraft, type ComposerDraft, type PasteBlock } from './composer.ts';

const IMAGE_TOKENS = /\[Image #\d+\] ?/g;

/** `text` without the places of its pasted images, or of those that `isGone` names. */
export const withoutImages = (text: string, isGone: (token: string) => boolean = () => true): string =>
  text.replace(IMAGE_TOKENS, (token) => (isGone(token.trimEnd()) ? '' : token));

const imagesIn = ({ text, pasteBlocks }: ComposerDraft): readonly PasteBlock[] =>
  pasteBlocks.filter(({ image, token }) => image && text.includes(token));

/** A paste as it was written down. */
export function readPasteBlock(value: unknown): PasteBlock | undefined {
  const { token, content, lineCount, image } = (value ?? {}) as Record<string, unknown>;
  if (typeof token !== 'string') return undefined;
  if (image !== undefined) {
    const pasted = AttachmentRecordSchema.safeParse(image);
    return pasted.success ? { token, content: token, lineCount: 1, image: pasted.data } : undefined;
  }
  return typeof content === 'string' && typeof lineCount === 'number' ? { token, content, lineCount } : undefined;
}

export class DraftImages {
  /** What the file of each session holds, as far as this app wrote or read it. */
  private readonly kept = new Map<string, readonly PasteBlock[]>();

  constructor(private readonly folder: string) {}

  /** Keeps the images of a draft. `sessionIds` are the sessions with a draft; what is kept of others goes. */
  save(sessionId: string, draft: ComposerDraft, sessionIds: () => readonly string[]): void {
    const images = imagesIn(draft);
    const before = this.kept.get(sessionId);
    if (before && before.length === images.length && before.every((block, i) => block === images[i])) return;
    this.kept.set(sessionId, images);
    if (images.length === 0) {
      this.remove(this.fileOf(sessionId));
      return;
    }
    writePrivateJsonAtomic(join(this.folder, this.fileOf(sessionId)), JSON.stringify(images), 'unsent images');
    const files = new Set(sessionIds().map((id) => this.fileOf(id)));
    for (const file of readdirSync(this.folder)) if (file.endsWith('.json') && !files.has(file)) this.remove(file);
  }

  /** A draft as it was left, with the images that are in its text. */
  load(sessionId: string, text: string): ComposerDraft {
    const pasteBlocks = text.search(IMAGE_TOKENS) < 0 ? [] : this.read(sessionId);
    if (pasteBlocks.length > 0) this.kept.set(sessionId, pasteBlocks);
    return foldDraft(withoutImages(text, (token) => !pasteBlocks.some((block) => block.token === token)), pasteBlocks);
  }

  private read(sessionId: string): readonly PasteBlock[] {
    const raw = readRegularPrivateFile(join(this.folder, this.fileOf(sessionId)));
    try {
      const blocks: unknown = raw === null ? [] : JSON.parse(raw);
      return !Array.isArray(blocks) ? [] : blocks.map(readPasteBlock).filter((block) => block?.image !== undefined) as readonly PasteBlock[];
    } catch {
      return [];
    }
  }

  private remove(file: string): void {
    const path = join(this.folder, file);
    if (existsSync(path)) unlinkSync(path);
  }

  private fileOf(sessionId: string): string {
    return `${encodeURIComponent(sessionId)}.json`;
  }
}
