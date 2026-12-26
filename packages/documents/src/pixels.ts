/** What the readers of pictures have in common. */

export interface Pixels {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

/** While it is read, a pixel takes about ten bytes of memory. */
const MAX_PIXELS = 150_000_000;

/** Its message is what a person is told. Every other error means that the file is damaged. */
export class UnreadablePicture extends Error {}

export const ofUnknownKind = (): UnreadablePicture => new UnreadablePicture("It is of a kind that can't be read here.");

export function checkSize(width: number, height: number): void {
  if (!(width > 0 && height > 0)) throw new UnreadablePicture('It is damaged.');
  if (width * height > MAX_PIXELS) throw new UnreadablePicture(`It is too large: ${width} x ${height} pixels.`);
}
