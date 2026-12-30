/** Makes a picture of this computer small enough to be the face of the assistant. */
import type { AssistantPicture } from '@goodvibes/contracts';

/** Its shorter side, sharp at the largest size it is shown at. The apps show the square in its middle. */
const SIDE = 384;
/** Of a very long one, more than this is never seen. */
const LONGEST = 4 * SIDE;

export async function smallPicture(path: string): Promise<AssistantPicture> {
  const bytes = await Bun.file(path).bytes();
  try {
    const picture = new Bun.Image(bytes);
    const { width, height } = await picture.metadata();
    const longest = Math.min(LONGEST, Math.round(SIDE * (Math.max(width, height) / Math.min(width, height))));
    // It can be turned when it is read, so the box is as wide as it is high
    const small = picture.resize(longest, longest, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 90 });
    return { type: 'image/webp', base64: await small.toBase64() };
  } catch {
    throw new Error('This file is no picture that can be shown. Take a PNG, JPEG or WebP file.');
  }
}
