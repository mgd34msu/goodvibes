/** Makes a picture of any size and kind that this browser can show into a small square one, cut from its middle. */
import type { AssistantPicture } from '@goodvibes/contracts';

/** Sharp at the largest size it is shown at, also on a dense screen. */
const SIDE = 384;

export async function squarePicture(file: Blob): Promise<AssistantPicture> {
  const address = URL.createObjectURL(file);
  try {
    const picture = new Image();
    picture.src = address;
    await picture.decode().catch(() => { throw new Error('This file is no picture that can be shown here. Take a PNG, JPEG or WebP file.'); });
    const canvas = document.createElement('canvas');
    canvas.width = SIDE;
    canvas.height = SIDE;
    // One drawn with lines has no size of its own
    const width = picture.naturalWidth || SIDE;
    const height = picture.naturalHeight || SIDE;
    const side = Math.min(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This browser can’t make the picture smaller.');
    context.imageSmoothingQuality = 'high';
    context.drawImage(picture, (width - side) / 2, (height - side) / 2, side, side, 0, 0, SIDE, SIDE);
    // Both keep what is see-through. A browser that can't write WebP makes a PNG.
    const [about = '', base64 = ''] = canvas.toDataURL('image/webp', 0.9).split(',');
    return { type: about.includes('image/webp') ? 'image/webp' : 'image/png', base64 };
  } finally {
    URL.revokeObjectURL(address);
  }
}
