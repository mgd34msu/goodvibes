/** Reads from an AVIF how it is to be turned and mirrored, which its decoder leaves out. */

interface Box {
  readonly type: string;
  readonly body: Buffer;
}

function* boxesIn(bytes: Buffer): Generator<Box> {
  for (let at = 0; at + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(at);
    const isLong = size === 1 && at + 16 <= bytes.length;
    const whole = isLong ? Number(bytes.readBigUInt64BE(at + 8)) : size === 0 ? bytes.length - at : size;
    const start = at + (isLong ? 16 : 8);
    if (whole < start - at) return;
    yield { type: bytes.toString('latin1', at + 4, at + 8), body: bytes.subarray(start, at + whole) };
    at += whole;
  }
}

/** Such a box begins with its version and three bytes of flags. */
const afterVersion = (body: Buffer | undefined): Buffer => (body ?? Buffer.alloc(0)).subarray(4);

/** The numbers, counted from 1, of what is said about the picture with this ID. */
function propertiesOf(ipma: Buffer, id: number): number[] {
  const hasLongIds = ipma[0] !== 0;
  const hasLongNumbers = ((ipma[3] ?? 0) & 1) !== 0;
  for (let at = 8, left = ipma.readUInt32BE(4); left > 0; left -= 1) {
    const isIt = (hasLongIds ? ipma.readUInt32BE(at) : ipma.readUInt16BE(at)) === id;
    at += hasLongIds ? 4 : 2;
    const count = ipma.readUInt8(at);
    at += 1;
    const width = hasLongNumbers ? 2 : 1;
    if (isIt) {
      return Array.from({ length: count }, (_, i) =>
        (hasLongNumbers ? ipma.readUInt16BE(at + i * 2) & 0x7fff : ipma.readUInt8(at + i) & 0x7f));
    }
    at += count * width;
  }
  return [];
}

/** By quarter turns against the clock: not mirrored after it, top and bottom changed, left and right changed. */
const ORIENTATIONS = [[1, 4, 2], [8, 5, 7], [3, 2, 4], [6, 7, 5]] as const;

/** How the picture is to be turned to stand upright, as EXIF counts it; 1 is not at all. */
export function avifOrientation(file: Uint8Array): number {
  try {
    const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
    const boxOf = (body: Buffer, type: string): Buffer | undefined => [...boxesIn(body)].find((box) => box.type === type)?.body;
    const meta = afterVersion(boxOf(bytes, 'meta'));
    const pitm = boxOf(meta, 'pitm');
    const about = boxOf(meta, 'iprp');
    const ipma = about && boxOf(about, 'ipma');
    if (!pitm || !about || !ipma) return 1;
    const properties = [...boxesIn(boxOf(about, 'ipco') ?? Buffer.alloc(0))];
    let turns = 0;
    let mirrored = 0;
    for (const number of propertiesOf(ipma, pitm[0] === 0 ? pitm.readUInt16BE(4) : pitm.readUInt32BE(4))) {
      const property = properties[number - 1];
      if (property?.type === 'irot') turns = (property.body[0] ?? 0) & 3;
      if (property?.type === 'imir') mirrored = 1 + ((property.body[0] ?? 0) & 1);
    }
    return ORIENTATIONS[turns]?.[mirrored] ?? 1;
  } catch {
    // It ends before what it says is in it.
    return 1;
  }
}
