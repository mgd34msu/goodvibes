/** Reads a JPEG XL. Its numbers keep up to 16 bits, which is how cameras store what their cells saw. */
import jxlWasm from 'jxl-oxide-wasm/module.wasm' with { type: 'file' };
import { partOfProgram } from './packed-files.ts';
import { checkSize, pngLines, UnreadablePicture } from './pixels.ts';

export interface JpegXlSamples {
  readonly width: number;
  readonly height: number;
  /** One for gray and three for colours, and one more for how much is seen. */
  readonly perPixel: number;
  readonly bits: number;
  readonly numbers: Uint8Array | Uint16Array;
}

/** What a pixel takes: what the decoder makes of it, the PNG, its lines, and what is handed out. */
const PIXEL_BYTES = 40;

let library: Promise<typeof import('jxl-oxide-wasm')> | undefined;

async function start(): Promise<typeof import('jxl-oxide-wasm')> {
  const jxl = await import('jxl-oxide-wasm');
  jxl.initSync({ module: await WebAssembly.compile(await partOfProgram(jxlWasm)) });
  return jxl;
}

/** The picture as a PNG, which is the only way in which the decoder hands it out. */
async function pngOf(bytes: Uint8Array): Promise<Uint8Array> {
  const { JxlImage } = await (library ??= start());
  const image = new JxlImage();
  try {
    image.feedBytes(bytes);
    const isKnown = image.tryInit();
    const { width, height, loaded } = image;
    if (!isKnown || !loaded || width === undefined || height === undefined) throw new UnreadablePicture('It is damaged.');
    checkSize(width, height, width * height * PIXEL_BYTES);
    // What `render` gives is gone with this.
    return image.render().encodeToPng();
  } finally {
    image.free();
  }
}

export async function readJpegXl(bytes: Uint8Array): Promise<JpegXlSamples> {
  const png = await pngOf(bytes);
  const { width, height, perPixel, bits, lines } = pngLines(Buffer.from(png.buffer, png.byteOffset, png.length));
  const inLine = width * perPixel;
  const numbers = bits === 8 ? new Uint8Array(inLine * height) : new Uint16Array(inLine * height);
  let at = 0;
  for (const line of lines) {
    if (bits === 8) numbers.set(line, at);
    else for (let i = 0; i < inLine; i += 1) numbers[at + i] = line[i * 2]! << 8 | line[i * 2 + 1]!;
    at += inLine;
  }
  return { width, height, perPixel, bits, numbers };
}
