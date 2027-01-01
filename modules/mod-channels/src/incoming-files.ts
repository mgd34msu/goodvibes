/**
 * Pictures, voice messages and other files that somebody writes with a message, as each chat service describes them, and
 * how they are got from it. Until a session takes the message only the description is kept here.
 */
import { z } from 'zod';
import { fetchPublicFile, piecesOfBody, readBoundedJsonStrict } from '@goodvibes/sandbox';
import { refusalOf, refusalSaid, serviceName, SLACK_FOR_NOW, type Reason } from './channel-errors.ts';
import { toSlack } from './slack-text.ts';

export const ArrivedFileSchema = z.object({
  name: z.string(),
  mimeType: z.string().optional(),
  /** Somebody speaks in it instead of writing. */
  isVoice: z.boolean().optional(),
  /** Where its service has it. */
  at: z.discriminatedUnion('service', [
    z.object({ service: z.literal('telegram'), id: z.string() }),
    z.object({ service: z.literal('whatsapp'), id: z.string() }),
    z.object({ service: z.literal('slack'), id: z.string() }),
    z.object({ service: z.literal('discord'), id: z.string(), channel: z.string(), message: z.string(), url: z.string() }),
    z.object({ service: z.literal('ntfy'), url: z.string() }),
  ]),
});
export type ArrivedFile = z.infer<typeof ArrivedFileSchema>;

/** What a message says and brings. */
export interface Said {
  readonly content: string;
  readonly files?: readonly ArrivedFile[] | undefined;
}

/** For a list of messages: the text with the names of the files. */
export const inWords = ({ content, files = [] }: Said): string => [content, ...files.map(({ name }) => `[${name}]`)].filter(Boolean).join('\n');

type Fields = Readonly<Record<string, unknown>>;
type Schema<T> = z.ZodType<T, z.ZodTypeDef, unknown>;

const fieldsOf = (value: unknown): Fields => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {});
const textIn = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

function listed<T>(schema: Schema<T>, value: unknown): T[] {
  return (Array.isArray(value) ? value : []).flatMap((one: unknown) => {
    const read = schema.safeParse(one);
    return read.success ? [read.data] : [];
  });
}

const saidWith = (lines: readonly string[], files: readonly ArrivedFile[]): Said =>
  ({ content: lines.filter(Boolean).join('\n'), ...(files.length > 0 ? { files } : {}) });

const isNothing = ({ content, files }: Said): boolean => content === '' && !files;

/** Something that is neither text nor a file, as a line of the message. */
const inBrackets = (kind: string, parts: readonly unknown[]): string =>
  `[${kind}: ${parts.filter((part) => typeof part === 'number' || textIn(part) !== '').join(', ').replace(/[[\]\s]+/g, ' ')}]`;
const notRead = (kind = ''): string => `[There is something in this message that GoodVibes can't read${kind && `: ${kind.replaceAll('_', ' ')}`}]`;

const ENDINGS: Readonly<Record<string, string>> = { jpeg: 'jpg', mpeg: 'mp3', plain: 'txt', quicktime: 'mov' };
/** For a file that has no name at its service. */
const named = (what: string, mimeType = ''): string => {
  const kind = /^[a-z]+\/([a-z0-9]+)/i.exec(mimeType)?.[1]?.toLowerCase();
  return kind ? `${what}.${ENDINGS[kind] ?? kind}` : what;
};

// --- Telegram ---

const TelegramFileSchema = z.object({ file_id: z.string(), file_name: z.string().optional(), mime_type: z.string().optional() });
/** What a bot is told of only by its kind. */
const NOT_READ_ON_TELEGRAM = ['story', 'paid_media', 'checklist', 'game'];

export function telegramSaid(message: unknown): Said {
  const m = fieldsOf(message);
  const files: ArrivedFile[] = [];
  const add = (value: unknown, name: string, about: Pick<ArrivedFile, 'isVoice'> = {}): void => {
    const file = TelegramFileSchema.safeParse(value).data;
    if (file) files.push({ name: file.file_name || name, mimeType: file.mime_type, ...about, at: { service: 'telegram', id: file.file_id } });
  };
  // One picture in several sizes, the largest last
  add(listed(TelegramFileSchema, m['photo']).at(-1), 'photo.jpg');
  add(m['video'], 'video.mp4');
  add(m['audio'], 'sound.mp3');
  add(m['voice'], 'voice message.ogg', { isVoice: true });
  add(m['video_note'], 'video message.mp4');
  // An animation stands there as a document too
  if (m['animation']) add(m['animation'], 'animation.mp4');
  else add(m['document'], 'file');
  const sticker = fieldsOf(m['sticker']);
  add(sticker, `sticker.${sticker['is_animated'] === true ? 'tgs' : sticker['is_video'] === true ? 'webm' : 'webp'}`);

  const venue = fieldsOf(m['venue']);
  const place = fieldsOf(m['location'] ?? venue['location']);
  const contact = fieldsOf(m['contact']);
  const poll = fieldsOf(m['poll']);
  return saidWith([
    textIn(m['text']) || textIn(m['caption']) || textIn(sticker['emoji']) || textIn(fieldsOf(m['dice'])['emoji']),
    place['latitude'] === undefined ? '' : inBrackets('Place', [venue['title'], venue['address'], place['latitude'], place['longitude']]),
    contact['phone_number'] === undefined ? '' : inBrackets('Contact', [contact['first_name'], contact['last_name'], contact['phone_number']]),
    poll['question'] === undefined ? '' : inBrackets('Poll', [poll['question'], ...listed(z.object({ text: z.string() }), poll['options']).map(({ text }) => text)]),
    ...NOT_READ_ON_TELEGRAM.filter((kind) => m[kind] !== undefined).map(notRead),
  ], files);
}

/** The pictures of an album come as messages of their own, and only one of them has the text. This is the first of them, with all. */
export function albumSaid(messages: readonly unknown[]): Said {
  const each = messages.map(telegramSaid);
  return saidWith(each.map(({ content }) => content), each.flatMap(({ files = [] }) => files));
}

// --- WhatsApp ---

const WhatsAppFileSchema = z.object({
  id: z.string(), mime_type: z.string().optional(), caption: z.string().optional(), filename: z.string().optional(), voice: z.boolean().optional(),
});
const WHATSAPP_NAMES: Readonly<Record<string, string>> = { image: 'photo', video: 'video', audio: 'sound', document: 'file', sticker: 'sticker' };
const WhatsAppContactSchema = z.object({
  name: z.object({ formatted_name: z.string() }).optional(),
  phones: z.array(z.object({ phone: z.string().optional() })).optional(),
});

/** Undefined for what is no message, as a thumb under one. */
export function whatsAppSaid(message: unknown): Said | undefined {
  const m = fieldsOf(message);
  const type = textIn(m['type']);
  const name = WHATSAPP_NAMES[type];
  const file = name === undefined ? undefined : WhatsAppFileSchema.safeParse(m[type]).data;
  let said: Said;
  if (name !== undefined && file) {
    const mimeType = file.mime_type;
    const of = file.voice ? 'voice message' : name;
    said = saidWith([textIn(file.caption)], [
      { name: file.filename || named(of, mimeType), mimeType, ...(file.voice ? { isVoice: true } : {}), at: { service: 'whatsapp', id: file.id } },
    ]);
  } else if (type === 'text') {
    said = saidWith([textIn(fieldsOf(m['text'])['body'])], []);
  } else if (type === 'location') {
    const place = fieldsOf(m['location']);
    said = saidWith([inBrackets('Place', [place['name'], place['address'], place['latitude'], place['longitude']])], []);
  } else if (type === 'contacts') {
    said = saidWith(listed(WhatsAppContactSchema, m['contacts'])
      .map((contact) => inBrackets('Contact', [contact.name?.formatted_name, ...(contact.phones ?? []).map(({ phone }) => phone)])), []);
  } else if (type === '' || type === 'reaction' || type === 'system') {
    return undefined;
  } else {
    said = saidWith([notRead(type === 'unsupported' || type === 'unknown' ? '' : type)], []);
  }
  return isNothing(said) ? undefined : said;
}

// --- Slack ---

const SlackFileSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  title: z.string().nullish(),
  mimetype: z.string().nullish(),
  mode: z.string().nullish(),
  subtype: z.string().nullish(),
  url_private: z.string().nullish(),
});
const SlackForwardedSchema = z.object({
  text: z.string().optional(),
  fallback: z.string().optional(),
  files: z.array(z.unknown()).optional(),
  is_share: z.boolean().nullish(),
});

/** `content` is still as Slack writes it, see `slack-text.ts`. */
export function slackSaid({ text, files, attachments }: { readonly text?: unknown; readonly files?: unknown; readonly attachments?: unknown }): Said {
  const written = textIn(text);
  // Without words of its own it is a message that was handed on. With words, the rest shows where their links lead.
  const handedOn = listed(SlackForwardedSchema, attachments).filter((one) => !written || one.is_share);
  const all = listed(SlackFileSchema, [...(Array.isArray(files) ? files : []), ...handedOn.flatMap((one) => one.files ?? [])])
    .filter(({ mode }) => mode !== 'tombstone');
  // It lies with another service. Slack only has its address.
  const isElsewhere = ({ mode }: (typeof all)[number]): boolean => mode === 'external';
  return saidWith([
    written,
    ...handedOn.map((one) => textIn(one.text) || textIn(one.fallback)),
    ...all.filter(isElsewhere).map(({ name, title, url_private: url }) => `${toSlack(textIn(title) || textIn(name) || 'file')}${url ? ` <${url}>` : ''}`),
  ], all.filter((file) => !isElsewhere(file)).map(({ id, name, title, mimetype, subtype }) => ({
    name: textIn(name) || textIn(title) || named('file', mimetype ?? ''),
    mimeType: mimetype ?? undefined,
    ...(subtype === 'slack_audio' ? { isVoice: true } : {}),
    at: { service: 'slack' as const, id },
  })));
}

// --- Discord ---

const DiscordFileSchema = z.object({ id: z.string(), filename: z.string(), content_type: z.string().optional(), url: z.string() });
const DiscordSharedSchema = z.object({ message: z.unknown() });
const VOICE_FLAG = 1 << 13;

export function discordSaid(message: unknown): Said {
  const m = fieldsOf(message);
  // A message that was handed on says nothing itself.
  const parts = [m, ...listed(DiscordSharedSchema, m['message_snapshots']).map((shared) => fieldsOf(shared.message))];
  const about = { channel: textIn(m['channel_id']), message: textIn(m['id']) };
  const poll = fieldsOf(m['poll']);
  const answers = listed(z.object({ poll_media: z.object({ text: z.string() }) }), poll['answers']);
  return saidWith([
    ...parts.flatMap((part) => [
      textIn(part['content']),
      ...listed(z.object({ name: z.string() }), part['sticker_items']).map(({ name }) => inBrackets('Sticker', [name])),
    ]),
    poll['question'] === undefined ? '' : inBrackets('Poll', [fieldsOf(poll['question'])['text'], ...answers.map((answer) => answer.poll_media.text)]),
  ], parts.flatMap((part) => {
    const isVoice = (Number(part['flags']) & VOICE_FLAG) !== 0;
    return listed(DiscordFileSchema, part['attachments']).map(({ id, filename, content_type: mimeType, url }) => ({
      name: isVoice ? 'voice message.ogg' : filename, mimeType, ...(isVoice ? { isVoice } : {}), at: { service: 'discord' as const, id, url, ...about },
    }));
  }));
}

// --- ntfy ---

const NtfyFileSchema = z.object({ name: z.string(), url: z.string(), type: z.string().optional() });

export function ntfySaid({ message, attachment }: { readonly message: string; readonly attachment?: unknown }): Said {
  const file = NtfyFileSchema.safeParse(attachment).data;
  return saidWith([message], file ? [{ name: file.name, mimeType: file.type, at: { service: 'ntfy', url: file.url } }] : []);
}

// --- Getting them ---

/** It may be there when it is asked for once more. */
export class FileLaterError extends Error {
  constructor(message: string, readonly waitMs?: number | undefined) {
    super(message);
  }
}

const FOR_FILES: Readonly<Record<Reason, string>> = {
  token: 'did not accept the token',
  address: 'does not have it any more',
  forbidden: 'does not give it to GoodVibes',
  tooMany: 'got too many requests',
  tooLong: 'gives out nothing that large',
  fault: 'has a fault',
};

async function refused(service: string, resp: Response): Promise<Error> {
  const { text, reason, waitMs } = await refusalOf(service, resp, {}, FOR_FILES);
  if (service === 'Telegram' && reason === 'tooLong') return new Error('Telegram gives bots no files over 20 MB');
  const isPassing = reason === 'tooMany' || reason === 'fault' || /temporarily/i.test(text);
  return isPassing ? new FileLaterError(text, waitMs) : new Error(text);
}

export interface FileAsking {
  readonly signal: AbortSignal;
  /** Asks its service. An answer that refuses or leads on to another address comes as it is. */
  readonly ask: (address: string, headers?: Readonly<Record<string, string>>) => Promise<Response>;
  /** A saved token. Throws when there is none. */
  readonly token: (key: string) => Promise<string>;
  /** Where the topic of the channel is, and what it is read with. */
  readonly ntfy: () => Promise<{ readonly topicUrl: string; readonly token?: string | undefined }>;
}

const ANSWER_BYTES = 1024 * 1024;
const TelegramPathSchema = z.object({ result: z.object({ file_path: z.string() }) });
const WhatsAppMediaSchema = z.object({ url: z.string() });
const SlackInfoSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  file: z.object({ url_private: z.string().nullish(), url_private_download: z.string().nullish(), mimetype: z.string().nullish() }).optional(),
});
const DiscordFileListSchema = z.object({ attachments: z.array(z.unknown()).optional(), message_snapshots: z.unknown() });

const isSlack = (address: string): boolean => /^https:\/\/(?:[a-z0-9-]+\.)*slack(?:-gov|-files)?\.com\//i.test(address);
const isPage = (resp: Response): boolean => resp.headers.get('content-type')?.toLowerCase().startsWith('text/html') === true;

/** The content of a file from its service, as it comes. */
export async function* contentOf({ at }: ArrivedFile, { ask, token, ntfy, signal }: FileAsking): AsyncGenerator<Uint8Array> {
  const service = serviceName(at.service);
  const answer = async <T>(resp: Response, schema: Schema<T>): Promise<T> => {
    if (!resp.ok) throw await refused(service, resp);
    return schema.parse(await readBoundedJsonStrict(resp, ANSWER_BYTES, service));
  };
  async function* bodyOf(resp: Response): AsyncGenerator<Uint8Array> {
    if (!resp.ok) throw await refused(service, resp);
    if (resp.body) yield* piecesOfBody(resp.body);
  }

  switch (at.service) {
    case 'telegram': {
      const bot = await token('TELEGRAM_BOT_TOKEN');
      const { result } = await answer(await ask(`https://api.telegram.org/bot${bot}/getFile?file_id=${encodeURIComponent(at.id)}`), TelegramPathSchema);
      yield* bodyOf(await ask(`https://api.telegram.org/file/bot${bot}/${encodeURI(result.file_path)}`));
      return;
    }
    case 'whatsapp': {
      const authorization = `Bearer ${await token('WHATSAPP_ACCESS_TOKEN')}`;
      // This address is good for five minutes.
      const { url } = await answer(await ask(`https://graph.facebook.com/v20.0/${encodeURIComponent(at.id)}`, { authorization }), WhatsAppMediaSchema);
      yield* bodyOf(await ask(url, { authorization }));
      return;
    }
    case 'slack': {
      const authorization = `Bearer ${await token('SLACK_BOT_TOKEN')}`;
      const { ok, error, file } = await answer(await ask(`https://slack.com/api/files.info?file=${encodeURIComponent(at.id)}`, { authorization }), SlackInfoSchema);
      if (error === 'missing_scope') throw new Error('The Slack app needs the permission files:read for that');
      const url = file?.url_private_download ?? file?.url_private;
      if (!ok) {
        const { text } = refusalSaid(service, error, FOR_FILES);
        throw SLACK_FOR_NOW.test(error ?? '') ? new FileLaterError(text) : new Error(text);
      }
      if (!url || !isSlack(url)) throw new Error('Slack does not say where it is');
      const resp = await ask(url, { authorization });
      // Whoever may not have it gets the page for signing in.
      if ((resp.status >= 300 && resp.status < 400) || (isPage(resp) && file?.mimetype?.startsWith('text/html') !== true)) {
        await resp.body?.cancel().catch(() => {});
        throw new Error('Slack does not give it to GoodVibes');
      }
      yield* bodyOf(resp);
      return;
    }
    case 'discord': {
      const resp = await ask(at.url);
      if (resp.status !== 403 && resp.status !== 404) {
        yield* bodyOf(resp);
        return;
      }
      // Its address is good for a day. The message has a new one.
      await resp.body?.cancel().catch(() => {});
      const authorization = `Bot ${await token('DISCORD_BOT_TOKEN')}`;
      const message = await answer(await ask(`https://discord.com/api/v10/channels/${at.channel}/messages/${at.message}`, { authorization }), DiscordFileListSchema);
      const file = discordSaid(message).files?.find((one) => one.at.service === 'discord' && one.at.id === at.id);
      if (file?.at.service !== 'discord') throw new Error(`${service} ${FOR_FILES.address}`);
      yield* bodyOf(await ask(file.at.url));
      return;
    }
    case 'ntfy': {
      const { topicUrl, token: own } = await ntfy();
      const { origin } = new URL(topicUrl);
      // It can also be a file that lies anywhere else.
      if (new URL(at.url).origin === origin) yield* bodyOf(await ask(at.url, own ? { authorization: `Bearer ${own}` } : {}));
      else yield* (await fetchPublicFile(at.url, signal)).pieces;
    }
  }
}
