/** Has a provider make pictures for an agent, and keeps them with its chat. */
import { MAX_ATTACHMENT_BYTES } from '@goodvibes/contracts';
import type { DriverTurnUsage } from '@goodvibes/driver-core';
import type { ImageWish, MadeImages, ToolFile } from '@goodvibes/tools-core';
import { keepToolFile } from './file-upload-chunks.ts';
import type { DaemonContext } from './daemon-context.ts';
import { sessionOrDefaultModel } from './turn-driver.ts';

const ENDINGS: Readonly<Record<string, string>> = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' };

/** What the picture shows, as far as that makes a name for a file. */
const nameFor = (prompt: string): string =>
  prompt.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-/u, '').slice(0, 40).replace(/-[^-]*$/u, (last) => (prompt.length > 40 ? '' : last)).replace(/-+$/u, '') || 'picture';

export async function makePictures(
  { dataDir, nativeDriver, sink }: Pick<DaemonContext, 'dataDir' | 'nativeDriver' | 'sink'>,
  wish: ImageWish,
  { sessionId, signal }: { readonly sessionId: string; readonly signal: AbortSignal },
  bookUsage: (model: string, usage: DriverTurnUsage) => void,
): Promise<MadeImages> {
  if (!nativeDriver) throw new Error("GoodVibes' own agent is switched off, and pictures are made with its providers.");
  const session = sink.getSession(sessionId);
  const { model, pictures, usage, without } = await nativeDriver.generateImages(wish, session && sessionOrDefaultModel(sink, session), signal);
  // The list of prices has only what a model takes for text. Under a name of its own it isn't used for pictures, and the user can say their price.
  bookUsage(`${model} images`, usage);
  const name = nameFor(wish.prompt);
  const files = await Promise.all(pictures.map(async ({ mimeType, dataBase64 }, at): Promise<ToolFile> => {
    const file = `${name}${at === 0 ? '' : `-${at + 1}`}.${ENDINGS[mimeType] ?? mimeType.slice('image/'.length)}`;
    const bytes = Buffer.from(dataBase64, 'base64');
    const { path, storedAs } = await keepToolFile(dataDir, sessionId, file, bytes);
    return bytes.length > MAX_ATTACHMENT_BYTES && storedAs !== undefined
      ? { name: file, mimeType, path, storedAs, sizeBytes: bytes.length }
      : { name: file, mimeType, path, dataBase64 };
  }));
  return { model, files, without };
}
