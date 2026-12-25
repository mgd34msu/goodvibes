/**
 * What goes to an agent with a message. The text names every attachment by its path, so one that is
 * left out here can still be opened by the agent.
 */
import { pathToFileURL } from 'node:url';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { AcpRequestError } from './protocol.ts';

type Block = Readonly<Record<string, unknown>>;

const MIB = 1024 * 1024;
/** Pictures and sound of one message together. */
const MEDIA_LIMIT_MIB = 30;
/** What Antigravity refuses beyond, for one attachment and for a whole message. */
const PICTURE_LIMIT_MIB = 10;
const SOUND_LIMIT_MIB = 20;
const TEXT_LIMIT_MIB = 1;
const MESSAGE_LIMIT_MIB = 50;

/** How the pictures models know begin. A model refuses one that is not what its type says. */
const PICTURE_BEGINNINGS: ReadonlyArray<readonly [type: string, beginning: RegExp]> = [
  ['image/png', /^\x89PNG\r\n\x1a\n/],
  ['image/jpeg', /^\xff\xd8\xff/],
  ['image/gif', /^GIF8[79]a/],
  ['image/webp', /^RIFF[^]{4}WEBP/],
  ['image/bmp', /^BM/],
];

/** The names sound files go by, and the one agents expect. */
const SOUND_TYPES: ReadonlyMap<string, string> = new Map([
  ['audio/wav', 'audio/wav'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/wave', 'audio/wav'],
  ['audio/vnd.wave', 'audio/wav'],
  ['audio/aac', 'audio/aac'],
  ['audio/x-aac', 'audio/aac'],
  ['audio/flac', 'audio/flac'],
  ['audio/x-flac', 'audio/flac'],
  ['audio/mpeg', 'audio/mpeg'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/mp4', 'audio/mp4'],
  ['audio/m4a', 'audio/mp4'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/ogg', 'audio/ogg'],
  ['audio/webm', 'audio/webm'],
]);

const PICTURES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const SOUNDS: ReadonlySet<string> = new Set(['audio/wav']);
const ANTIGRAVITY_PICTURES: ReadonlySet<string> = new Set(['image/bmp', 'image/jpeg', 'image/png', 'image/webp']);
const ANTIGRAVITY_SOUNDS: ReadonlySet<string> = new Set(SOUND_TYPES.values());

const TEXT_TYPE = /^(?:text\/.+|application\/(?:json|ld\+json|xml|(?:x-)?(?:javascript|typescript|yaml|sh)))$/;
/** Files browsers send without a type, or with a wrong one: `.ts` is a video to them. */
const TEXT_ENDINGS: ReadonlySet<string> = new Set((
  '.txt .text .log .md .mdx .markdown .rst .adoc .tex .org .csv .tsv .diff .patch'
  + ' .json .jsonc .json5 .jsonl .ndjson .xml .svg .yaml .yml .toml .ini .cfg .conf .properties .env .lock'
  + ' .js .mjs .cjs .jsx .ts .mts .cts .tsx .vue .svelte .astro .html .htm .css .scss .sass .less'
  + ' .sh .bash .zsh .fish .ps1 .bat .cmd .sql .graphql .gql .proto .cmake .mk .gradle .tf .hcl .nix'
  + ' .c .h .cc .cpp .cxx .hh .hpp .m .mm .cs .fs .go .rs .zig .java .kt .kts .scala .groovy .swift .dart'
  + ' .py .pyi .ipynb .rb .php .pl .pm .lua .r .jl .hs .ml .mli .ex .exs .erl .clj .cljs .elm .nim .vim .asm .s'
).split(' '));

function statedType(attachment: AttachmentRecord): string {
  return attachment.mimeType.split(';', 1)[0]!.trim().toLowerCase();
}

function pictureType(stated: string, dataBase64: string): string | undefined {
  if (!stated.startsWith('image/')) return undefined;
  const beginning = Buffer.from(dataBase64.slice(0, 16), 'base64').toString('latin1');
  return PICTURE_BEGINNINGS.find(([, begins]) => begins.test(beginning))?.[0] ?? stated;
}

function sizeOf(dataBase64: string): number {
  const padding = dataBase64.endsWith('==') ? 2 : dataBase64.endsWith('=') ? 1 : 0;
  return Math.floor((dataBase64.length * 3) / 4) - padding;
}

function textOf(dataBase64: string): string | undefined {
  const bytes = Buffer.from(dataBase64, 'base64');
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes('\0') ? undefined : text;
  } catch {
    return undefined;
  }
}

/** Counts what already goes along with a message. */
class Room {
  private media = 0;
  private message: number;

  constructor(text: string) {
    this.message = Buffer.byteLength(text);
  }

  hasForMedia(bytes: number): boolean {
    return this.media + bytes <= MEDIA_LIMIT_MIB * MIB;
  }

  hasInMessage(bytes: number): boolean {
    return this.message + bytes <= MESSAGE_LIMIT_MIB * MIB;
  }

  take(bytes: number, isMedia: boolean): void {
    this.message += bytes;
    if (isMedia) this.media += bytes;
  }
}

type Taken = { readonly block: Block; readonly bytes: number; readonly isMedia: boolean } | undefined;

function blockForAgent(stated: string, data: string, can: (what: string) => boolean, room: Room): Taken {
  const picture = pictureType(stated, data);
  const sound = SOUND_TYPES.get(stated);
  const bytes = sizeOf(data);
  if (!room.hasForMedia(bytes)) return undefined;
  if (picture && PICTURES.has(picture) && can('image')) return { block: { type: 'image', data, mimeType: picture }, bytes, isMedia: true };
  if (sound && SOUNDS.has(sound) && can('audio')) return { block: { type: 'audio', data, mimeType: sound }, bytes, isMedia: true };
  return undefined;
}

/** Antigravity says no to a whole message that holds too much, so nothing may go along that it refuses. */
function blockForAntigravity(attachment: AttachmentRecord, stated: string, data: string, can: (what: string) => boolean, room: Room): Taken {
  const bytes = sizeOf(data);
  const picture = pictureType(stated, data);
  if (picture && ANTIGRAVITY_PICTURES.has(picture)) {
    if (!can('image')) return undefined;
    const isTooLarge = bytes > PICTURE_LIMIT_MIB * MIB;
    if (!isTooLarge && !room.hasForMedia(bytes)) return undefined;
    if (isTooLarge || !room.hasInMessage(bytes)) {
      // Left out in silence, the user would take it as seen.
      throw new AcpRequestError(
        `The picture "${attachment.name}" is too large for Antigravity. It takes up to ${PICTURE_LIMIT_MIB} MB per picture and ${MESSAGE_LIMIT_MIB} MB per message.`,
        -32602,
      );
    }
    return { block: { type: 'image', data, mimeType: picture }, bytes, isMedia: true };
  }
  const sound = SOUND_TYPES.get(stated);
  if (sound && ANTIGRAVITY_SOUNDS.has(sound)) {
    const fits = bytes <= SOUND_LIMIT_MIB * MIB && room.hasForMedia(bytes) && room.hasInMessage(bytes);
    return can('audio') && fits ? { block: { type: 'audio', data, mimeType: sound }, bytes, isMedia: true } : undefined;
  }
  if (!attachment.path || !can('embeddedContext')) return undefined;
  const uri = pathToFileURL(attachment.path).href;
  if (stated === 'application/pdf') {
    const size = attachment.sizeBytes;
    if (!room.hasInMessage(size)) return undefined;
    return { block: { type: 'resource_link', uri, name: attachment.name, mimeType: stated, size }, bytes: size, isMedia: false };
  }
  const saysText = TEXT_TYPE.test(stated);
  if (!saysText && !TEXT_ENDINGS.has(/\.[^.]*$/.exec(attachment.name)?.[0].toLowerCase() ?? '')) return undefined;
  if (bytes > TEXT_LIMIT_MIB * MIB || !room.hasInMessage(bytes)) return undefined;
  const text = textOf(data);
  if (text === undefined) return undefined;
  return { block: { type: 'resource', resource: { uri, mimeType: saysText ? stated : 'text/plain', text } }, bytes, isMedia: false };
}

/**
 * The text, then the attachments the agent's model takes as they are.
 * @param capabilities what the agent said it takes in a prompt
 * @throws {AcpRequestError} for a picture Antigravity cannot be given at all
 */
export function acpPromptBlocks(
  text: string,
  attachments: readonly AttachmentRecord[] | undefined,
  capabilities: Readonly<Record<string, unknown>> | null,
  isAntigravity: boolean,
): ReadonlyArray<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [{ type: 'text', text }];
  const can = (what: string): boolean => capabilities?.[what] === true;
  const room = new Room(text);
  for (const attachment of attachments ?? []) {
    const data = attachment.dataBase64;
    if (!data) continue;
    const stated = statedType(attachment);
    const taken = isAntigravity
      ? blockForAntigravity(attachment, stated, data, can, room)
      : blockForAgent(stated, data, can, room);
    if (!taken) continue;
    room.take(taken.bytes, taken.isMedia);
    blocks.push({ ...taken.block });
  }
  return blocks;
}
