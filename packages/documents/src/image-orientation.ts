/** Turns pictures that say how they are to be turned: `Bun.Image` does so by itself only for a JPEG. */

function upright(image: Bun.Image, orientation: number): Bun.Image {
  switch (orientation) {
    case 2: return image.flop();
    case 3: return image.rotate(180);
    case 4: return image.flip();
    case 6: return image.rotate(90);
    case 8: return image.rotate(270);
    default: return image;
  }
}

/** @param orientation how it is to be turned to stand upright, as EXIF and TIFF count it; 1 is not at all */
export async function turned(image: Bun.Image, orientation: number): Promise<Bun.Image> {
  if (orientation !== 5 && orientation !== 7) return upright(image, orientation);
  // These two are mirrored as well, and `Bun.Image` turns before it mirrors.
  return upright(new Bun.Image(await image.flop().png({ compressionLevel: 1 }).bytes()), orientation === 5 ? 8 : 6);
}
