/**
 * The files of a conversation, attached or brought by tools, on their way to a model: each in the fullest form the
 * model reads and has room for. When its provider turns a request down because of one, the request goes out again
 * with a simpler form of it.
 */
import { firstChars, type AttachmentRecord } from '@goodvibes/contracts';
import { isLost, notesOnLostPages } from '@goodvibes/documents/pages';
import type { PdfPage } from '@goodvibes/documents/pdf';
import { pictureTypeOf, type EncodedPicture, type PictureLimits } from '@goodvibes/documents/pictures';
import {
  ATTACHMENT_PATH,
  choosePages,
  noteOnScans,
  notesOnPages,
  pagesToDraw,
  partsOfPages,
  PICTURE_TOKENS,
  readWithTool,
  tokensOfPage,
  type PagesOfFile,
  type ReadImage,
} from '@goodvibes/tools-core';
import { estimateConversationTokens, neededMessages, setFileTokens } from './compaction.ts';
import { hasContent, MadeFiles } from './converted-file-cache.ts';
import type { ModelInputs } from './model-inputs.ts';
import { isContextSizeExceededError, ProviderHttpError } from './retry.ts';
import type { ConversationMessage, NativeProviderKind, WireMessage, WirePart } from './wire-shared.ts';

type Messages = readonly ConversationMessage[];
type ModelFile = AttachmentRecord | ReadImage;

export interface FileTarget {
  readonly model: string;
  readonly providerId: string;
  readonly kind: NativeProviderKind;
  /** Another model gave the reply before this one. */
  readonly isNew?: boolean | undefined;
  /** What it reads beside text, as far as that is known. */
  readonly inputs: () => Promise<ModelInputs>;
  /** How many tokens a conversation can have. */
  readonly room: () => number;
  /** The provider said that a request is too long for the model. */
  readonly onTooLong?: ((refusal: unknown) => void) | undefined;
  /** Whether the model has taken a picture, or its provider said that it takes none. */
  readonly onPictures?: ((isTaken: boolean) => void) | undefined;
}

/**
 * How a file goes out: as it is; a picture drawn anew and smaller; a PDF with some of its pages; the pages of a PDF as
 * text and pictures, or as text alone; or only a sentence that says why it is not there.
 */
type Form = 'whole' | 'small' | 'part' | 'pages' | 'text' | 'named';

interface Sent {
  readonly form: Form;
  /** Why it is only named. */
  readonly why?: Reason | undefined;
  /** The provider has answered a request it was in. */
  readonly isTaken?: boolean | undefined;
  /** How much it takes in the conversation. */
  readonly tokens: number;
  /** Not all of a PDF fits: only as many pages go along as `tokens` lets there be. */
  readonly isCut?: boolean | undefined;
}

/** Why a file is not there, in the words for the model and in those for the user. */
interface Reason {
  readonly model: string;
  readonly user: string;
  /** No model could be shown it. */
  readonly isOfFile?: boolean | undefined;
}

const NO_ROOM: Reason = { model: 'No more pictures fit into one request.', user: 'No more pictures fit into one request.' };
const READS_NONE: Reason = { model: 'The model in use cannot look at such files; the user can.', user: 'It reads only text.' };

const notShown = (problem: string): Shown => ({ parts: [], missing: { model: `It cannot be shown to you. ${problem}`, user: problem, isOfFile: true } });

/** What becomes of a file in a request. */
interface Shown {
  readonly parts: readonly WirePart[];
  /** Of PDFs in them. */
  readonly pages?: number | undefined;
  readonly missing?: Reason | undefined;
  /** For the user. */
  readonly notes?: readonly string[] | undefined;
  /** The one of them on pages a model that reads only text has nothing of. */
  readonly noteOnScans?: string | undefined;
}

interface Request {
  readonly messages: readonly WireMessage[];
  /** What the user is to know of the files that came since the last reply, and after a change of the model of earlier ones. */
  readonly notes: readonly string[];
  readonly pictures: number;
  /** All files together, as base64. */
  readonly size: number;
}

/** How much one request can hold. */
interface RequestLimits {
  readonly pictures: number;
  /** Of PDFs the model reads itself. */
  readonly pages: number;
  /** All files, by the length of their base64. */
  readonly size: number;
}

const MB = 1024 * 1024;
/** The size providers draw larger pictures down to themselves, with less than 1 MB of base64. */
const SMALL: PictureLimits = { maxSide: 1_568, maxBytes: 700_000, isDrawnAnew: true };
const TAKE_WEBP: ReadonlySet<string> = new Set(['openai', 'openai-codex', 'google', 'openrouter', 'mistral', 'github-copilot', 'xai']);

/** What Gemini counts for a page of a PDF, its text included. */
const GOOGLE_PAGE_TOKENS = 560;
/** Up to this share of the room everything goes along whole; else it is cut to the smaller one, which leaves some for the conversation. */
const WHOLE_SHARE = 0.7;
const CUT_SHARE = 0.6;

const isClaude = ({ model, kind }: FileTarget): boolean => kind === 'anthropic' || /claude/i.test(model);

/** What the makers say they take. `count` is how many pictures go along. */
function pictureLimits(target: FileTarget, count: number): PictureLimits {
  const { providerId, kind } = target;
  if (isClaude(target)) {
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

/** The same for all files of a request, with room for its text. */
function requestLimits(target: FileTarget): RequestLimits {
  if (isClaude(target)) {
    const most = target.room() > 500_000 ? 600 : 100;
    return { pictures: most, pages: most, size: 26 * MB };
  }
  if (target.kind === 'google') return { pictures: 3_000, pages: 1_000, size: 18 * MB };
  if (target.providerId === 'groq') return { pictures: 5, pages: Infinity, size: 4 * MB };
  return { pictures: target.providerId === 'mistral' ? 8 : 500, pages: Infinity, size: 40 * MB };
}

const NO_REASON_TO_TRY_AGAIN: ReadonlySet<number> = new Set([401, 402, 403, 408, 429]);
/** With these a provider says that it does not take the request as it is. */
const TURNED_DOWN: ReadonlySet<number> = new Set([400, 413, 415, 422]);
const ABOUT_PICTURES = /\bimages?\b|image_url|input_image|inline_?data|picture|vision|modalit|multi-?modal|media.?type/i;
const ABOUT_PDFS = /\bpdfs?\b|\bdocuments?\b|\bfiles?\b|input_file|file_data|document_url/i;
const ABOUT_SIZE = /too (?:large|big|many|long)|\bsize\b|exceed|at most|maximum|dimension|pixel|\d\s*[mk]i?b\b/i;
const ABOUT_ITS_KIND = /format|decode|process|corrupt|invalid image|could not|unable|truncated|media.?type/i;
const ABOUT_COUNT = /too many (?:images?|pictures?|media|files?|attachments?)|(?:number|count) of (?:images?|pictures?|media|files?)|(?:at most|up to|no more than|only|maximum(?: of)?|limit(?: of)?)\D{0,12}\d+ (?:images?|pictures?|media|files?)|\d+ (?:images?|pictures?) (?:max|per|allowed)/i;
const ABOUT_TOKENS = /\btokens?\b|\bcontext\b/i;
const TOO_MUCH_DATA = /request_too_large|\b(?:request|payload|body|entity)\b.{0,30}(?:too large|exceed)|(?:too large|exceed).{0,30}\b(?:request|payload|body)\b/i;
/** With less than this it is not the files that make a request too large. */
const LITTLE_DATA = 256 * 1024;

const saidBy = (err: ProviderHttpError): string => `${err.message} ${err.body}`;

const isTooMuchData = (err: unknown, request: Request): boolean =>
  err instanceof ProviderHttpError && request.size > LITTLE_DATA
    && (err.statusCode === 413 || TOO_MUCH_DATA.test(saidBy(err))) && !ABOUT_TOKENS.test(saidBy(err));

const isTooLong = (err: unknown): boolean =>
  isContextSizeExceededError(err) || (err instanceof ProviderHttpError && err.statusCode === 413 && ABOUT_TOKENS.test(saidBy(err)));

/** Whether a provider turned a request down in a way that a file in it can be the reason of. */
function canBeAboutFiles(err: unknown): err is ProviderHttpError {
  return err instanceof ProviderHttpError
    && !NO_REASON_TO_TRY_AGAIN.has(err.statusCode)
    && (TURNED_DOWN.has(err.statusCode) || ABOUT_PICTURES.test(saidBy(err)) || ABOUT_PDFS.test(saidBy(err)));
}

const statedType = (file: ModelFile): string => file.mimeType.split(';', 1)[0]!.trim().toLowerCase();

const isPdf = (file: ModelFile): boolean =>
  hasContent(file) && (statedType(file) === 'application/pdf' || file.dataBase64?.startsWith('JVBERi0') === true);

function isPicture(file: ModelFile): boolean {
  if (!file.dataBase64 || isPdf(file)) return false;
  return statedType(file).startsWith('image/') || pictureTypeOf(Buffer.from(file.dataBase64.slice(0, 172), 'base64')) !== undefined;
}

/** How long the file is in base64. */
const sizeInRequest = (file: ModelFile): number =>
  file.dataBase64?.length ?? ('sizeBytes' in file ? Math.ceil(file.sizeBytes / 3) * 4 : 0);

const isToSee = (file: ModelFile): boolean => isPdf(file) || isPicture(file);

/** The files of a message that a model is to get. */
function filesOf(message: ConversationMessage): readonly ModelFile[] {
  if (isResult(message)) return message.images ?? [];
  return message.role === 'user' ? message.attachments ?? [] : [];
}

const isResult = ({ role, endsCall }: ConversationMessage): boolean => role === 'tool' || endsCall !== undefined;

const rangeOf = (file: ModelFile): ReadImage['pages'] => ('pages' in file ? file.pages : undefined);

function nameOf(file: ModelFile): string {
  const name = 'name' in file ? file.name : file.path ?? '';
  return (name.startsWith(ATTACHMENT_PATH) ? name.slice(ATTACHMENT_PATH.length).replace(/^[^/]*\//, '') : name).replaceAll('"', "'");
}

/** What the agent's tool for reading finds the file under. */
function pathOf(file: ModelFile): string | undefined {
  const id = 'name' in file ? file.id : file.fileId;
  return id === undefined ? file.path : `${ATTACHMENT_PATH}${id}/${nameOf(file)}`;
}

function howMany(files: readonly ModelFile[]): string {
  const pdfs = files.filter(isPdf).length;
  const pictures = files.length - pdfs;
  return [
    ...(pictures > 0 ? [`${pictures} ${pictures === 1 ? 'picture' : 'pictures'}`] : []),
    ...(pdfs > 0 ? [`${pdfs} ${pdfs === 1 ? 'PDF' : 'PDFs'}`] : []),
  ].join(' and ');
}

const quoted = (files: readonly ModelFile[]): string => files.map((file) => `"${nameOf(file)}"`).join(', ');

const MAX_NAMED = 5;

/** Pictures for the user. Pasted ones and those of a tool often have the same name, or none. */
function namedOrCounted(files: readonly ModelFile[]): string {
  const names = [...new Set(files.map(nameOf).filter(Boolean))].slice(0, MAX_NAMED).map((name) => `"${name}"`);
  const others = files.length - names.length;
  if (others === 0) return names.join(', ');
  const count = `${others} ${names.length > 0 ? 'other ' : ''}${others === 1 ? 'picture' : 'pictures'}`;
  return names.length > 0 ? `${names.join(', ')} and ${count}` : count;
}

/** The files among `files` that are missing, those with the same reason together. */
function missingAmong(files: readonly ModelFile[], shown: ReadonlyMap<ModelFile, Shown>): Array<{ readonly why: Reason; readonly files: ModelFile[] }> {
  const groups = new Map<string, { readonly why: Reason; readonly files: ModelFile[] }>();
  for (const file of files) {
    const why = shown.get(file)?.missing;
    if (!why) continue;
    const group = groups.get(why.model) ?? { why, files: [] };
    group.files.push(file);
    groups.set(why.model, group);
  }
  return [...groups.values()];
}

/** The messages between two of the model's own: what it gets to read at once. */
function readAtOnce(messages: Messages): Messages[] {
  const groups: ConversationMessage[][] = [[]];
  for (const message of messages) {
    if (message.role === 'assistant') groups.push([]);
    else groups.at(-1)!.push(message);
  }
  return groups;
}

const sum = (numbers: readonly number[]): number => numbers.reduce((all, one) => all + one, 0);

/** How much each of `sizes` can have of `room`: the small ones all they need, the others the same. */
function shares(sizes: readonly number[], room: number): number[] {
  const given = sizes.map(() => 0);
  const bySize = sizes.map((size, at) => ({ size, at })).sort((a, b) => a.size - b.size);
  let left = room;
  for (const [i, { size, at }] of bySize.entries()) {
    const share = Math.min(size, Math.floor(left / (sizes.length - i)));
    given[at] = share;
    left -= share;
  }
  return given;
}

/** A PDF for a model that reads PDFs itself. */
const isOwnPdf = (form: Form): boolean => form === 'whole' || form === 'part';

const pagesForm = (inputs: ModelInputs): Form => (inputs.pictures ? 'pages' : 'text');

/** How a file goes out that no provider has refused yet. A model nothing is known of gets pictures to try, and PDFs as text. */
function firstForm(inputs: ModelInputs, file: ModelFile): Sent {
  const tokens = PICTURE_TOKENS;
  if (isPicture(file)) return inputs.pictures === false ? { form: 'named', why: READS_NONE, tokens: 50 } : { form: 'whole', tokens };
  return { form: !inputs.pdfs ? pagesForm(inputs) : rangeOf(file) ? 'part' : 'whole', tokens };
}

/** What is tried after a refusal. Only a picture whose size or format was the reason can still be taken when it is made anew. */
function simpler(form: Form, isOfPdf: boolean, isWorthMakingAnew: boolean, inputs: ModelInputs): Form {
  if (isOfPdf) return isOwnPdf(form) ? pagesForm(inputs) : 'text';
  return form === 'whole' && isWorthMakingAnew ? 'small' : 'named';
}

/** How a page of a PDF counts in a form. */
const pageTokens = ({ kind }: FileTarget, form: Form) => (page: PdfPage, hasPicture: boolean): number =>
  (kind === 'google' && isOwnPdf(form) ? GOOGLE_PAGE_TOKENS : tokensOfPage(page, hasPicture && form !== 'text'));

export class ModelFiles {
  /** Per model, how a file goes out. */
  private readonly sent = new Map<string, WeakMap<ModelFile, Sent>>();
  /** Per model, what its provider said a request can hold at most. */
  private readonly limits = new Map<string, Partial<RequestLimits>>();
  private readonly made = new MadeFiles();

  /**
   * Decides how the files go out that this model has not got yet, and notes how much they take, so that the
   * conversation can be made to fit.
   */
  async decide(target: FileTarget, messages: Messages, signal: AbortSignal): Promise<void> {
    const sent = this.sentTo(target.model);
    for (const group of readAtOnce(messages)) {
      const files = group.flatMap(filesOf).filter(isToSee);
      if (files.length === 0) continue;
      const taken = sum(files.map((file) => (isPdf(file) ? sent.get(file)?.tokens ?? 0 : 0)));
      // Since then the provider can have said that the model has less room.
      const isDecided = files.every((file) => sent.has(file)) && (taken === 0 || taken <= target.room());
      const inputs = isDecided ? {} : await target.inputs();
      const forms = files.map((file) => ({ file, how: sent.get(file) ?? firstForm(inputs, file) }));
      const pdfs = isDecided ? [] : forms.filter(({ file, how }) => isPdf(file) && how.form !== 'named');
      const sizes = await Promise.all(pdfs.map(({ file, how }) => this.tokensOf(target, file, how.form, signal)));
      // Nothing counts as decided before, as a stop can come while the files are read.
      for (const { file, how } of forms) {
        sent.set(file, how);
        // Another model can have had the conversation in between.
        setFileTokens(file, how.tokens);
      }
      if (pdfs.length === 0) continue;
      const others = estimateConversationTokens(group.map((message) => ({
        ...message,
        images: message.images?.filter((file) => !isPdf(file)),
        attachments: message.attachments?.filter((file) => !isPdf(file)),
      })));
      const room = target.room();
      const isWhole = others + sum(sizes) <= room * WHOLE_SHARE;
      const each = isWhole ? sizes : shares(sizes, Math.max(room * CUT_SHARE - others, room * 0.2));
      for (const [i, { file }] of pdfs.entries()) this.give(target.model, file, each[i]!, each[i]! < sizes[i]!);
    }
  }

  /** The messages as they went out last. */
  async asLastSent(target: FileTarget, messages: Messages, signal: AbortSignal): Promise<readonly WireMessage[]> {
    await this.decide(target, messages, signal);
    return (await this.request(target, messages, signal)).messages;
  }

  /** `call` gets the messages, and what the user is to know of the files in them once the provider takes them. */
  async send<T>(
    target: FileTarget,
    messages: Messages,
    call: (messages: readonly WireMessage[], notes: readonly string[]) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const files = messages.flatMap(filesOf).filter(isToSee);
    await this.decide(target, messages, signal);
    const sent = this.sentTo(target.model);
    const limits = this.limits.get(target.model);
    const before = files.map((file) => ({ file, how: sent.get(file)! }));
    let tookPictures = false;
    let refusal: ProviderHttpError | undefined;
    for (;;) {
      const request = await this.request(target, messages, signal);
      try {
        const result = await call(request.messages, request.notes);
        for (const file of files) sent.set(file, { ...sent.get(file)!, isTaken: true });
        if (request.pictures > 0 && (await target.inputs()).pictures === undefined) target.onPictures?.(true);
        return result;
      } catch (err) {
        if (files.length > 0 && isTooMuchData(err, request)) {
          this.makeSmaller(target.model, files, request);
          continue;
        }
        if (files.length > 0 && isTooLong(err)) {
          target.onTooLong?.(err);
          if (this.cutShorter(target, messages)) continue;
        } else if (files.length > 0 && canBeAboutFiles(err)) {
          tookPictures ||= (await target.inputs()).pictures === true;
          if (await this.simplify(target, err, files, request, signal)) {
            refusal ??= err;
            continue;
          }
        }
        // No form of the files made the provider take the request, so it said nothing about them or how much it takes:
        // it can have refused it for a reason of its own, such as an empty account.
        this.limits.set(target.model, limits ?? {});
        if (!isTooLong(err)) {
          for (const { file, how } of before) {
            sent.set(file, how);
            setFileTokens(file, how.tokens);
          }
          if (tookPictures) target.onPictures?.(true);
        }
        // The first answer says best why. What came earlier in the conversation is made shorter by the caller.
        throw canBeAboutFiles(err) && !isTooLong(err) ? refusal ?? err : err;
      }
    }
  }

  private sentTo(model: string): WeakMap<ModelFile, Sent> {
    const sent = this.sent.get(model) ?? new WeakMap<ModelFile, Sent>();
    this.sent.set(model, sent);
    return sent;
  }

  /** Lets a PDF take `tokens`, all it needs or less. */
  private give(model: string, file: ModelFile, tokens: number, isCut: boolean): void {
    const sent = this.sentTo(model).get(file)!;
    this.sentTo(model).set(file, { ...sent, tokens, isCut, form: isCut && sent.form === 'whole' ? 'part' : sent.form });
    setFileTokens(file, tokens);
  }

  private async tokensOf(target: FileTarget, file: ModelFile, form: Form, signal: AbortSignal): Promise<number> {
    const read = await this.made.pages(file, signal);
    if ('problem' in read) return PICTURE_TOKENS;
    const { first = 1, last } = rangeOf(file) ?? {};
    const tokens = pageTokens(target, form);
    return sum(read.pages.slice(first - 1, last).map((page) => tokens(page, true)));
  }

  /** For a provider that takes less data at once: large pictures are drawn smaller, then fewer files go along. */
  private makeSmaller(model: string, files: readonly ModelFile[], request: Request): void {
    const sent = this.sentTo(model);
    const large = files.filter((file) => isPicture(file) && sent.get(file)!.form === 'whole' && (file.dataBase64?.length ?? 0) > MB);
    for (const file of large) sent.set(file, { form: 'small', tokens: PICTURE_TOKENS });
    if (large.length === 0) this.limits.set(model, { ...this.limits.get(model), size: Math.floor(request.size / 2) });
  }

  /** Cuts the PDFs the model is to read now when they are most of a request that is too long for it. */
  private cutShorter(target: FileTarget, messages: Messages): boolean {
    const sent = this.sentTo(target.model);
    const pdfs = neededMessages(messages).flatMap(filesOf).filter((file) => isPdf(file) && sent.get(file)?.form !== 'named');
    const sizes = pdfs.map((file) => sent.get(file)!.tokens);
    const size = sum(sizes);
    if (size < 2_000 || size * 2 < estimateConversationTokens(messages)) return false;
    const each = shares(sizes, Math.min(size, target.room()) * CUT_SHARE);
    for (const [i, file] of pdfs.entries()) this.give(target.model, file, each[i]!, true);
    return true;
  }

  /** Puts the files a refusal can be about into their next simpler form. False when there is none left. */
  private async simplify(target: FileTarget, err: ProviderHttpError, files: readonly ModelFile[], request: Request, signal: AbortSignal): Promise<boolean> {
    const said = saidBy(err);
    const sent = this.sentTo(target.model);
    if (request.pictures > 1 && ABOUT_COUNT.test(said)) {
      const stated = Math.max(0, ...(said.match(/\d+/g) ?? []).map(Number).filter((number) => number < request.pictures));
      this.limits.set(target.model, { ...this.limits.get(target.model), pictures: stated || Math.floor(request.pictures / 2) });
      return true;
    }
    const formOf = (file: ModelFile): Form => sent.get(file)!.form;
    const isAboutSize = ABOUT_SIZE.test(said);
    const isAboutKind = ABOUT_ITS_KIND.test(said);
    // Of a PDF whose pages went as text alone nothing is left that could be refused.
    const inIt = files.filter((file) => formOf(file) !== 'named' && formOf(file) !== 'text');
    const open = inIt.filter((file) => sent.get(file)!.isTaken !== true);
    // Files that were taken one by one can become too much together.
    const candidates = open.length > 0 || !isAboutSize ? open : inIt;
    const meant = candidates.filter((file) => (isPdf(file) && isOwnPdf(formOf(file)) ? ABOUT_PDFS : ABOUT_PICTURES).test(said));
    const toChange = meant.length > 0 ? meant : candidates;
    if (!isAboutSize && !isAboutKind && toChange.some((file) => isPicture(file) || formOf(file) === 'pages')) target.onPictures?.(false);
    const inputs = await target.inputs();
    const why = `The provider of the model turned the request down: ${firstChars(err.message.replace(/\s+/g, ' '), 300)}`;
    await Promise.all(toChange.map(async (file) => {
      const { isTaken: _isTaken, ...before } = sent.get(file)!;
      const form = simpler(before.form, isPdf(file), isAboutSize || isAboutKind, inputs);
      const tokens = isPdf(file) && !before.isCut ? await this.tokensOf(target, file, form, signal) : before.tokens;
      sent.set(file, { ...before, form, tokens, ...(form === 'named' ? { why: { model: why, user: why } } : {}) });
      setFileTokens(file, tokens);
    }));
    return toChange.length > 0;
  }

  /** The newest files go along first, as far as a request can hold them. */
  private async request(target: FileTarget, messages: Messages, signal: AbortSignal): Promise<Request> {
    const sent = this.sentTo(target.model);
    const files = [...new Set(messages.toReversed().flatMap(filesOf).filter(isToSee))];
    const shown = new Map<ModelFile, Shown>();
    if (files.length === 0) return { messages: messages.map((message) => withFiles(message, shown)), notes: [], pictures: 0, size: 0 };
    const most = { ...requestLimits(target), ...this.limits.get(target.model) };
    const pictures = files.filter(isPicture);
    const hasPages = files.some((file) => sent.get(file)!.form === 'pages');
    const limits = pictureLimits(target, hasPages ? Infinity : pictures.length);
    const limitsOf = (file: ModelFile): PictureLimits => (sent.get(file)!.form === 'small' ? { ...limits, ...SMALL } : limits);
    // Those that have to be made are made side by side.
    await Promise.all(pictures.filter((file) => sent.get(file)!.form !== 'named').map((file) => this.made.pictures(file, limitsOf(file), signal)));

    const left = { ...most };
    for (const file of files) {
      const one = isPicture(file)
        ? await this.shownPicture(file, sent.get(file)!, limitsOf(file), left, signal)
        : await this.shownPdf(target, file, sent.get(file)!, left, most.size, signal);
      shown.set(file, one);
      left.pages -= one.pages ?? 0;
      for (const part of one.parts) {
        if (part.type === 'picture') left.pictures -= 1;
        if (part.type !== 'text') left.size -= part.dataBase64.length;
      }
    }
    const news = neededMessages(messages).flatMap(filesOf);
    const earlier = target.isNew ? [...new Set(messages.flatMap(filesOf))].filter((file) => !news.includes(file)) : [];
    return {
      messages: messages.map((message) => withFiles(message, shown)),
      notes: [
        // Of a tool's files the agent says itself what it could not read.
        ...missingAmong(news.filter((file) => 'name' in file), shown).map(({ why, files: missing }) => `${quoted(missing)} did not go to the model. ${why.user}`),
        ...news.flatMap((file) => shown.get(file)?.notes ?? []),
        ...missingAmong(earlier.filter(isPicture), shown).flatMap(({ why, files: missing }) =>
          (why.isOfFile ? [] : [`${namedOrCounted(missing)} from earlier in the chat did not go to this model. ${why.user}`])),
        ...earlier.flatMap((file) => shown.get(file)?.noteOnScans ?? []),
      ],
      pictures: most.pictures - left.pictures,
      size: most.size - left.size,
    };
  }

  private async shownPicture(file: ModelFile, { form, why }: Sent, limits: PictureLimits, left: RequestLimits, signal: AbortSignal): Promise<Shown> {
    if (form === 'named') return { parts: [], missing: why };
    const made = await this.made.pictures(file, limits, signal);
    if ('problem' in made) return notShown(made.problem);
    const pictures = made.pictures.flatMap((page) => (isLost(page) ? [] : [page]));
    if (pictures.length > left.pictures || sum(pictures.map(({ dataBase64 }) => dataBase64.length)) > left.size) return { parts: [], missing: NO_ROOM };
    const notes = notesOnLostPages(nameOf(file) || 'the picture', made.pictures);
    return {
      parts: [...pictures.map((picture): WirePart => ({ type: 'picture', ...picture })), ...notes.map((note): WirePart => ({ type: 'text', text: `[${note}]` }))],
      notes: 'name' in file ? notes : [],
    };
  }

  private async shownPdf(
    target: FileTarget,
    file: ModelFile,
    { form, tokens, isCut }: Sent,
    left: RequestLimits,
    maxSize: number,
    signal: AbortSignal,
  ): Promise<Shown> {
    const name = nameOf(file) || 'document.pdf';
    const fits = sizeInRequest(file) <= left.size;
    const read = await this.made.pages(file, signal);
    if ('problem' in read) {
      // Its provider can perhaps read more of a damaged one.
      return form === 'whole' && !read.problem.includes('locked') && fits
        ? { parts: [{ type: 'pdf', name, dataBase64: await this.made.whole(file) }] }
        : notShown(read.problem);
    }
    const { pages } = read;
    const range = rangeOf(file);
    if (range && range.first > pages.length) return notShown(`It has only ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}.`);
    const maxTokens = isCut ? tokens : Infinity;
    const path = pathOf(file);
    const howToRead = path === undefined ? undefined : readWithTool(path);
    if (isOwnPdf(form) && left.pages > 0) {
      const choice = choosePages(pages, range, { maxTokens, maxPages: left.pages, maxPictures: Infinity, tokensOf: pageTokens(target, form) });
      const { first, last } = choice;
      const isAll = first === 1 && last === pages.length;
      const isTooMuch = choice.maxChars !== undefined || (isAll && !fits);
      const made = isTooMuch ? undefined : isAll ? { dataBase64: await this.made.whole(file) } : await this.made.part(file, first, last, signal);
      // One that is too large for a request can still go as pictures of its pages.
      if (made && 'dataBase64' in made && made.dataBase64.length <= left.size) {
        const shown: Shown = isAll
          ? { parts: [{ type: 'pdf', name, dataBase64: made.dataBase64 }] }
          : shownPages({ name, howToRead, choice, pdf: made.dataBase64, pictures: new Map(), hasPictures: true });
        return { ...shown, pages: last - first + 1 };
      }
    }
    const hasPictures = form !== 'text' && (await target.inputs()).pictures !== false;
    const choice = choosePages(pages, range, { maxTokens, maxPictures: hasPictures ? Math.max(0, left.pictures) : 0, tokensOf: tokensOfPage });
    const drawn = await this.made.drawn(file, pagesToDraw(choice), maxSize, signal);
    const pictures = new Map<number, EncodedPicture>();
    let size = 0;
    for (const number of choice.toDraw) {
      const picture = drawn.get(number);
      if (!picture) continue;
      size += picture.dataBase64.length;
      if (size > left.size) break;
      pictures.set(number, picture);
    }
    return shownPages({ name, howToRead, choice, pictures, hasPictures });
  }
}

const shownPages = (pages: PagesOfFile): Shown => ({ parts: partsOfPages(pages), notes: notesOnPages(pages), noteOnScans: noteOnScans(pages) });

/** The message with its files as they are shown, and a sentence in the place of those that are not. */
function withFiles(message: ConversationMessage, shown: ReadonlyMap<ModelFile, Shown>): WireMessage {
  const files = filesOf(message);
  if (files.length === 0) return message;
  const { attachments: _attachments, images: _images, ...rest } = message;
  const sentences = missingAmong(files, shown).map(({ why, files: missing }) => (isResult(message)
    ? `[${howMany(missing)} came with this result. ${why.model}]`
    : `[The user attached ${quoted(missing)}. ${why.model}]`));
  const others = files.flatMap((file) =>
    (shown.has(file) || !file.path ? [] : [`[Attached file: ${nameOf(file)} (${file.mimeType}) at ${file.path}]`]));
  const parts = files.flatMap((file) => shown.get(file)?.parts ?? []);
  const texts = parts.flatMap((part) => (part.type === 'text' ? [part.text] : []));
  const isText = texts.length === parts.length;
  return {
    ...rest,
    content: [message.content, ...sentences, ...others, ...(isText ? texts : [])].filter(Boolean).join('\n'),
    ...(isText ? {} : { parts }),
  };
}
