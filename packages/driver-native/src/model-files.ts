/**
 * The files of a conversation, attached or brought by tools, on their way to a model: each in a form its provider
 * takes. When the provider turns a request down because of one, the request goes out again with a simpler form of it.
 */
import type { AttachmentRecord } from '@goodvibes/contracts';
import { encodedPictures, pictureTypeOf, type EncodedPicture, type PictureLimits } from '@goodvibes/documents/pictures';
import type { ReadImage } from '@goodvibes/tools-core';
import { isContextSizeExceededError, ProviderHttpError } from './retry.ts';
import type { ConversationMessage, NativeProviderKind, WireMessage, WirePart } from './wire-shared.ts';

type Messages = readonly ConversationMessage[];
type ModelFile = AttachmentRecord | ReadImage;

export interface FileTarget {
  readonly model: string;
  readonly providerId: string;
  readonly kind: NativeProviderKind;
}

/** `named` is only a sentence that says why the file is not there. */
type Form = 'whole' | 'small' | 'named';

interface Sent {
  readonly form: Form;
  /** Why it is only named. */
  readonly why?: string | undefined;
  /** The provider has answered a request it was in. */
  readonly isTaken?: boolean | undefined;
}

type Prepared = { readonly pictures: readonly EncodedPicture[] } | { readonly problem: string };

const MB = 1024 * 1024;
/** The size providers draw larger pictures down to themselves, with at most 1 MB of base64. */
const SMALL: PictureLimits = { maxSide: 1_568, maxBytes: 0.75 * MB, isDrawnAnew: true };
const TAKE_WEBP: ReadonlySet<string> = new Set(['openai', 'openai-codex', 'google', 'openrouter', 'mistral', 'github-copilot', 'xai']);

/** What the makers say they take. `count` is how many pictures go along. */
function pictureLimits({ model, providerId, kind }: FileTarget, count: number): PictureLimits {
  if (kind === 'anthropic' || /claude/i.test(model)) {
    // The most bytes are of base64, which is a third longer than the file.
    const most = (providerId.startsWith('amazon-bedrock') ? 5 : 10) * MB * 0.75;
    return { alsoTakes: ['image/webp', 'image/gif'], maxSide: count > 20 ? 3_000 : 8_000, maxBytes: most };
  }
  return {
    ...(TAKE_WEBP.has(providerId) || kind === 'google' || kind === 'openai-responses' ? { alsoTakes: ['image/webp'] as const } : {}),
    ...(providerId === 'mistral' ? { maxSide: 10_000 } : {}),
    ...(providerId === 'groq' ? { maxBytes: 4 * MB * 0.75 } : {}),
  };
}

const NO_REASON_TO_TRY_AGAIN: ReadonlySet<number> = new Set([401, 402, 403, 408, 429]);
/** With these a provider says that it does not take the request as it is. */
const TURNED_DOWN: ReadonlySet<number> = new Set([400, 413, 415, 422]);
const ABOUT_PICTURES = /\bimages?\b|image_url|input_image|inline_?data|picture|vision|modalit|multi-?modal|media.?type/i;
const ABOUT_PDFS = /\bpdfs?\b|\bdocuments?\b|\bfiles?\b|input_file|file_data/i;
const ABOUT_SIZE = /too (?:large|big|many|long)|\bsize\b|exceed|at most|maximum|dimension|pixel|\d\s*[mk]i?b\b/i;
const ABOUT_ITS_KIND = /format|decode|process|corrupt|invalid image|could not|unable|truncated|media.?type/i;

const saidBy = (err: ProviderHttpError): string => `${err.message} ${err.body}`;

/** Whether a provider turned a request down in a way that a file in it can be the reason of. */
function canBeAboutFiles(err: unknown): err is ProviderHttpError {
  return err instanceof ProviderHttpError
    && !NO_REASON_TO_TRY_AGAIN.has(err.statusCode)
    && !isContextSizeExceededError(err)
    && (TURNED_DOWN.has(err.statusCode) || ABOUT_PICTURES.test(saidBy(err)) || ABOUT_PDFS.test(saidBy(err)));
}

const statedType = (file: ModelFile): string => file.mimeType.split(';', 1)[0]!.trim().toLowerCase();

const isPdf = (file: ModelFile): boolean => statedType(file) === 'application/pdf' || file.dataBase64?.startsWith('JVBERi0') === true;

function isPicture(file: ModelFile): boolean {
  if (!file.dataBase64 || isPdf(file)) return false;
  return statedType(file).startsWith('image/') || pictureTypeOf(Buffer.from(file.dataBase64.slice(0, 172), 'base64')) !== undefined;
}

const nameOf = (file: ModelFile): string => ('name' in file ? file.name : file.path ?? '');

function howMany(files: readonly ModelFile[]): string {
  const pdfs = files.filter(isPdf).length;
  const pictures = files.length - pdfs;
  return [
    ...(pictures > 0 ? [`${pictures} ${pictures === 1 ? 'picture' : 'pictures'}`] : []),
    ...(pdfs > 0 ? [`${pdfs} ${pdfs === 1 ? 'PDF' : 'PDFs'}`] : []),
  ].join(' and ');
}

/** What the model reads in the place of files it does not get. */
function sentences(message: ConversationMessage, missing: ReadonlyMap<ModelFile, string>): string[] {
  return [...new Set(missing.values())].map((why) => {
    const files = [...missing].flatMap(([file, reason]) => (reason === why ? [file] : []));
    return message.role === 'tool'
      ? `[${howMany(files)} came with this result. ${why}]`
      : `[The user attached ${files.map((file) => `"${nameOf(file)}"`).join(', ')}. ${why}]`;
  });
}

/** The files of a message that a model is to get. */
function filesOf(message: ConversationMessage): readonly ModelFile[] {
  if (message.role === 'tool') return message.images ?? [];
  return message.role === 'user' ? message.attachments ?? [] : [];
}

export class ModelFiles {
  /** Per model, how a file went out last. */
  private readonly sent = new Map<string, WeakMap<ModelFile, Sent>>();
  private readonly prepared = new WeakMap<ModelFile, Map<string, Promise<Prepared>>>();

  constructor(private readonly readsNoPictures: (model: string) => boolean) {}

  /** The messages as they would go out now. */
  asLastSent(target: FileTarget, messages: Messages, signal: AbortSignal): Promise<readonly WireMessage[]> {
    return this.wireMessages(target, messages, (file) => this.firstForm(target.model, file), signal);
  }

  private firstForm(model: string, file: ModelFile): Sent {
    return this.sent.get(model)?.get(file) ?? (this.readsNoPictures(model)
      ? { form: 'named', why: 'The model in use cannot look at such files; the user can.' }
      : { form: 'whole' });
  }

  async send<T>(
    target: FileTarget,
    messages: Messages,
    call: (messages: readonly WireMessage[]) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const files = messages.flatMap(filesOf).filter((file) => isPdf(file) || isPicture(file));
    if (files.length === 0) return call(await this.asLastSent(target, messages, signal));
    const sent = this.sent.get(target.model) ?? new WeakMap<ModelFile, Sent>();
    this.sent.set(target.model, sent);
    const forms = new Map(files.map((file) => [file, this.firstForm(target.model, file)]));
    const formOf = (file: ModelFile): Sent => forms.get(file) ?? { form: 'whole' };
    let refusal: ProviderHttpError | undefined;
    for (;;) {
      const wire = await this.wireMessages(target, messages, formOf, signal);
      try {
        const result = await call(wire);
        for (const file of files) sent.set(file, { ...formOf(file), isTaken: true });
        return result;
      } catch (err) {
        if (!canBeAboutFiles(err)) throw err;
        const next = simplerForms(err, files, formOf);
        // Without any file it is turned down too: the first answer says best why.
        if (next.size === 0) throw refusal ?? err;
        refusal ??= err;
        for (const [file, form] of next) forms.set(file, form);
      }
    }
  }

  private async wireMessages(target: FileTarget, messages: Messages, formOf: (file: ModelFile) => Sent, signal: AbortSignal): Promise<WireMessage[]> {
    const count = messages.flatMap(filesOf).filter(isPicture).length;
    const limits = pictureLimits(target, count);
    return Promise.all(messages.map(async (message): Promise<WireMessage> => {
      const files = filesOf(message);
      if (files.length === 0) return message;
      const missing = new Map<ModelFile, string>();
      const texts: string[] = [];
      const parts: WirePart[] = [];
      for (const file of files) {
        const { form, why = '' } = formOf(file);
        if (isPicture(file)) {
          const made = form === 'named' ? { problem: why } : await this.picturesOf(file, form === 'small' ? { ...limits, ...SMALL } : limits, signal);
          if ('problem' in made) missing.set(file, made.problem);
          else parts.push(...made.pictures.map((picture) => ({ type: 'picture' as const, ...picture })));
        } else if (isPdf(file) && file.dataBase64) {
          if (form === 'named') missing.set(file, why);
          else parts.push({ type: 'pdf', name: nameOf(file) || 'document.pdf', dataBase64: file.dataBase64 });
        } else if (file.path) {
          texts.push(`[Attached file: ${nameOf(file)} (${file.mimeType}) at ${file.path}]`);
        }
      }
      const { attachments: _attachments, images: _images, ...rest } = message;
      return {
        ...rest,
        content: [message.content, ...sentences(message, missing), ...texts].filter(Boolean).join('\n'),
        ...(parts.length > 0 ? { parts } : {}),
      };
    }));
  }

  /** The picture as it can go out, made once for the same limits. */
  private picturesOf(file: ModelFile, limits: PictureLimits, signal: AbortSignal): Promise<Prepared> {
    const made = this.prepared.get(file) ?? new Map<string, Promise<Prepared>>();
    this.prepared.set(file, made);
    const key = JSON.stringify(limits);
    const known = made.get(key);
    if (known) {
      return known.catch((err: unknown) => {
        if (signal.aborted) throw err;
        // Only the one who asked first has stopped.
        return this.picturesOf(file, limits, signal);
      });
    }
    const making = encodedPictures(file.dataBase64 ?? '', limits, signal).then(
      (pictures): Prepared => ({ pictures }),
      (err: unknown): Prepared => {
        if (signal.aborted) {
          made.delete(key);
          throw err;
        }
        return { problem: `It cannot be shown to you. ${err instanceof Error ? err.message : String(err)}` };
      },
    );
    made.set(key, making);
    return making;
  }
}

/** The files a refusal can be about, each in its next simpler form. */
function simplerForms(err: ProviderHttpError, files: readonly ModelFile[], formOf: (file: ModelFile) => Sent): ReadonlyMap<ModelFile, Sent> {
  const said = saidBy(err);
  const isAboutSize = err.statusCode === 413 || ABOUT_SIZE.test(said);
  const inIt = files.filter((file) => formOf(file).form !== 'named');
  const open = inIt.filter((file) => formOf(file).isTaken !== true);
  // Files that were taken one by one can become too much together.
  const candidates = open.length > 0 || !isAboutSize ? open : inIt;
  const meant = candidates.filter((file) => (isPdf(file) ? ABOUT_PDFS : ABOUT_PICTURES).test(said));
  const named: Sent = { form: 'named', why: `The provider of the model turned the request down: ${err.message.replace(/\s+/g, ' ').slice(0, 300)}` };
  return new Map((meant.length > 0 ? meant : candidates).map((file): [ModelFile, Sent] => {
    const canBeSmaller = isPicture(file) && formOf(file).form === 'whole' && (isAboutSize || ABOUT_ITS_KIND.test(said));
    return [file, canBeSmaller ? { form: 'small' } : named];
  }));
}
