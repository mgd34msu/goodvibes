/** Recordings of browsers: Opus in a WebM file. Some speech services only take the same sound in an Ogg file. */
import { LONGEST_PART_MS, PART_MAY_END_MS } from '@goodvibes/contracts/recordings';

const [TRACK, TRACK_NUMBER, CODEC, CODEC_PRIVATE, SAMPLING_FREQUENCY, SIMPLE_BLOCK, BLOCK] = [0xae, 0xd7, 0x86, 0x63a2, 0xb5, 0xa3, 0xa1];
/** Segment, tracks, audio, cluster and block group. What is in them is read one after the other. */
const FOLDERS = new Set([0x18538067, 0x1654ae6b, TRACK, 0xe1, 0x1f43b675, 0xa0]);
/** Opus counts in samples of this rate, whatever was recorded. */
const RATE = 48_000;
/** The first word of Ogg pages is this. */
const PAGE = 'OggS';
/** The most pieces of 255 bytes a page has. */
const PAGE_PIECES = 255;

interface WebmSound {
  /** Of the sound that was recorded. */
  readonly sampleRate: number;
  /** So many samples at the beginning are not to be heard. */
  readonly preSkip: number;
  readonly packets: readonly Uint8Array[];
}

/** Takes a recording apart. One that ends in the middle, as when its browser was killed, goes up to its last whole packet. Undefined when it isn't Opus in WebM. */
export function readWebmOpus(file: Buffer): WebmSound | undefined {
  if (file.length < 4 || file.readUInt32BE(0) !== 0x1a45dfa3) return undefined;
  let at = 0;
  let tracks = 0;
  let isOpus = false;
  let head: Buffer | undefined;
  let sampleRate = RATE;
  const packets: Uint8Array[] = [];

  /** The numbers of WebM: the first byte says how many bytes there are. Undefined at the end of the file. */
  const number = (withMark: boolean): number | undefined => {
    const first = file[at];
    if (first === undefined || first === 0) return undefined;
    const length = Math.clz32(first) - 23;
    if (at + length > file.length) return undefined;
    let value = withMark ? first : first & (0xff >> length);
    let isOpen = value === 0xff >> length;
    for (let i = 1; i < length; i += 1) {
      const byte = file[at + i]!;
      value = value * 256 + byte;
      isOpen &&= byte === 0xff;
    }
    at += length;
    // Something recorded live is written before its length is known
    return isOpen && !withMark ? Infinity : value;
  };

  for (;;) {
    const id = number(true);
    const size = id === undefined ? undefined : number(false);
    if (id === undefined || size === undefined) break;
    if (id === TRACK) tracks += 1;
    if (FOLDERS.has(id)) continue;
    if (at + size > file.length) break;
    const content = file.subarray(at, at + size);
    if (id === CODEC) isOpus = content.toString('latin1') === 'A_OPUS';
    else if (id === CODEC_PRIVATE) head = content;
    else if (id === SAMPLING_FREQUENCY && (size === 4 || size === 8)) sampleRate = size === 8 ? content.readDoubleBE() : content.readFloatBE();
    else if (id === TRACK_NUMBER && size !== 1) return undefined;
    else if (id === SIMPLE_BLOCK || id === BLOCK) {
      // Its track in one byte, its time in two, and what it is like. Several packets in one block don't come from a browser
      if (!isOpus || tracks !== 1 || (content[3]! & 0x06) !== 0) return undefined;
      if (content.length > 4) packets.push(content.subarray(4));
    }
    at += size;
  }
  if (packets.length === 0) return undefined;
  const preSkip = head && head.length >= 12 && head.toString('latin1', 0, 8) === 'OpusHead' ? head.readUInt16LE(10) : 0;
  return { sampleRate, preSkip, packets };
}

/** How long a packet sounds, in samples. Its first byte tells. */
function samplesOf(packet: Uint8Array): number {
  const [first = 0, second = 0] = packet;
  const kind = first >> 3;
  const ms = kind < 12 ? [10, 20, 40, 60][kind & 3]! : kind < 16 ? [10, 20][kind & 1]! : [2.5, 5, 10, 20][kind & 3]!;
  const frames = [1, 2, 2, second & 63][first & 3]!;
  return ms * frames * (RATE / 1000);
}

/** The check number of Ogg pages: a CRC with 0x04c11db7, from the highest bit on. */
const CRC = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte << 24;
  for (let bit = 0; bit < 8; bit += 1) value = value < 0 ? (value << 1) ^ 0x04c11db7 : value << 1;
  return value;
});

function checkNumber(page: Uint8Array): number {
  let value = 0;
  for (const byte of page) value = ((value << 8) ^ CRC[(value >>> 24) ^ byte]!) >>> 0;
  return value;
}

/** How many entries a packet has in the table of its page. The last one is below 255, and says that the packet is over. */
const piecesOf = (packet: Uint8Array): number => Math.floor(packet.length / 255) + 1;

/**
 * The same packets in an Ogg file, as RFC 7845 describes it. Its head says mono and 16,000 Hz, which is what speech
 * services ask for: whoever plays Opus gets any packet in any rate, and with as many channels, as they want.
 */
export function oggOpus({ preSkip, packets }: Pick<WebmSound, 'preSkip' | 'packets'>): Buffer<ArrayBuffer> {
  const pages: Buffer[] = [];
  const add = (content: readonly Uint8Array[], samples: number, kind: number): void => {
    const table = content.flatMap((packet) => [...Array<number>(piecesOf(packet) - 1).fill(255), packet.length % 255]);
    const head = Buffer.alloc(27);
    head.write(PAGE, 0, 'latin1');
    head[5] = kind;
    head.writeBigUInt64LE(BigInt(samples), 6);
    // Any number tells this sound from others in the same file, and there are none
    head.writeUInt32LE(1, 14);
    head.writeUInt32LE(pages.length, 18);
    head[26] = table.length;
    const page = Buffer.concat([head, Uint8Array.from(table), ...content]);
    page.writeUInt32LE(checkNumber(page), 22);
    pages.push(page);
  };

  const opusHead = Buffer.alloc(19);
  opusHead.write('OpusHead', 0, 'latin1');
  opusHead[8] = 1;
  opusHead[9] = 1;
  opusHead.writeUInt16LE(preSkip, 10);
  opusHead.writeUInt32LE(16_000, 12);
  add([opusHead], 0, 2);
  const maker = Buffer.from('GoodVibes');
  const opusTags = Buffer.alloc(16 + maker.length);
  opusTags.write('OpusTags', 0, 'latin1');
  opusTags.writeUInt32LE(maker.length, 8);
  maker.copy(opusTags, 12);
  add([opusTags], 0, 0);

  let samples = 0;
  let begunAt = 0;
  let pieces = 0;
  let waiting: Uint8Array[] = [];
  for (const packet of packets) {
    // A page is about a second
    if (waiting.length > 0 && (samples - begunAt >= RATE || pieces + piecesOf(packet) > PAGE_PIECES)) {
      add(waiting, samples, 0);
      waiting = [];
      pieces = 0;
      begunAt = samples;
    }
    waiting.push(packet);
    pieces += piecesOf(packet);
    samples += samplesOf(packet);
  }
  add(waiting, samples, 4);
  return Buffer.concat(pages);
}

/** Takes an Ogg file with one Opus sound apart, as chat services bring voice messages. Undefined when it is something else. */
function readOggOpus(file: Buffer): Pick<WebmSound, 'preSkip' | 'packets'> | undefined {
  const packets: Buffer[] = [];
  let begun: Buffer[] = [];
  let sound: number | undefined;
  for (let at = 0; at + 27 <= file.length;) {
    if (file.toString('latin1', at, at + 4) !== PAGE) return undefined;
    sound ??= file.readUInt32LE(at + 14);
    if (sound !== file.readUInt32LE(at + 14)) return undefined;
    const table = file.subarray(at + 27, at + 27 + file[at + 26]!);
    at += 27 + table.length;
    for (const length of table) {
      begun.push(file.subarray(at, at + length));
      at += length;
      if (length === PAGE_PIECES) continue;
      packets.push(begun.length === 1 ? begun[0]! : Buffer.concat(begun));
      begun = [];
    }
  }
  const [head, , ...rest] = packets;
  // The byte after the number of channels, the gain and the rates is 0 for mono and stereo
  if (!head || head.length < 19 || head.toString('latin1', 0, 8) !== 'OpusHead' || head[18] !== 0 || rest.length === 0) return undefined;
  return { preSkip: head.readUInt16LE(10), packets: rest };
}

/** A quiet place is so long. */
const QUIET_PACKETS = 10;

/**
 * An Ogg file with a long Opus sound in several ones, because some speech services take no more than a minute at once.
 * Undefined when it is short or something else. A part ends where the least is said: there the packets are smallest.
 */
export function oggOpusParts(file: Buffer): readonly Buffer<ArrayBuffer>[] | undefined {
  const sound = readOggOpus(file);
  if (!sound) return undefined;
  const { preSkip, packets } = sound;
  const lengths = packets.map(samplesOf);
  const parts: Buffer<ArrayBuffer>[] = [];
  const [mayEnd, longest] = [PART_MAY_END_MS, LONGEST_PART_MS].map((ms) => ms * (RATE / 1000)) as [number, number];
  for (let from = 0; from < packets.length;) {
    let end = from;
    let quietest = Infinity;
    let size = 0;
    let to = from;
    for (let samples = 0; to < packets.length && samples + lengths[to]! <= longest; to += 1) {
      samples += lengths[to]!;
      size += packets[to]!.length - (to - from >= QUIET_PACKETS ? packets[to - QUIET_PACKETS]!.length : 0);
      if (samples < mayEnd || size >= quietest) continue;
      quietest = size;
      end = to + 1 - QUIET_PACKETS / 2;
    }
    if (to === packets.length) end = to;
    parts.push(oggOpus({ preSkip: from === 0 ? preSkip : 0, packets: packets.slice(from, Math.max(end, from + 1)) }));
    from = Math.max(end, from + 1);
  }
  return parts.length > 1 ? parts : undefined;
}
