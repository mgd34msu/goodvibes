import type { ReadImage } from '@goodvibes/tools-core';
import { isContextSizeExceededError, ProviderHttpError } from './retry.ts';
import type { ConversationMessage } from './wire-shared.ts';

type Messages = readonly ConversationMessage[];

const NO_REASON_TO_TRY_AGAIN = new Set([401, 402, 403, 408, 429]);

/** Whether a provider turned a request down because of a picture in it. */
function refusesPictures(err: unknown): err is ProviderHttpError {
  return err instanceof ProviderHttpError
    && !NO_REASON_TO_TRY_AGAIN.has(err.statusCode)
    && !isContextSizeExceededError(err)
    && /\bimages?\b|image_url|input_image|inline_?data|picture|vision|modalit|multi-?modal|media.?type|\bpdf\b/i.test(`${err.message} ${err.body}`);
}

function howMany(images: readonly ReadImage[]): string {
  const pdfs = images.filter((image) => image.mimeType === 'application/pdf').length;
  const pictures = images.length - pdfs;
  return [
    ...(pictures > 0 ? [`${pictures} ${pictures === 1 ? 'picture' : 'pictures'}`] : []),
    ...(pdfs > 0 ? [`${pdfs} ${pdfs === 1 ? 'PDF' : 'PDFs'}`] : []),
  ].join(' and ');
}

/** The messages with a sentence in the place of the tool pictures that are `withheld` for a reason. */
function withoutPictures(messages: Messages, withheld: (image: ReadImage) => string | undefined): Messages {
  return messages.map((message) => {
    if (!message.images?.length) return message;
    const kept = message.images.filter((image) => withheld(image) === undefined);
    if (kept.length === message.images.length) return message;
    const reasons = new Set(message.images.flatMap((image) => withheld(image) ?? []));
    const sentences = [...reasons].map((reason) => (
      `[${howMany(message.images!.filter((image) => withheld(image) === reason))} came with this result. ${reason}]`));
    const { images: _images, ...rest } = message;
    return {
      ...rest,
      content: [message.content, ...sentences].filter(Boolean).join('\n'),
      ...(kept.length > 0 ? { images: kept } : {}),
    };
  });
}

/**
 * Pictures of tool results for models that cannot look at them. The list of models says it of some.
 * Of the others the provider does, by turning the request down, and it would do so for the rest of
 * the conversation: the request goes out again without them.
 */
export class ToolPictures {
  /** Per model: `true` for a picture its provider took, or why it did not. */
  private readonly known = new Map<string, WeakMap<ReadImage, true | string>>();

  constructor(private readonly readsNoPictures: (model: string) => boolean) {}

  async send<T>(model: string, messages: Messages, call: (messages: Messages) => Promise<T>): Promise<T> {
    if (!messages.some((message) => message.images?.length)) return call(messages);
    if (this.readsNoPictures(model)) {
      return call(withoutPictures(messages, () => 'The model in use cannot look at such files; the user can.'));
    }
    const known = this.known.get(model) ?? new WeakMap<ReadImage, true | string>();
    this.known.set(model, known);
    const refused = (image: ReadImage): string | undefined => {
      const answer = known.get(image);
      return answer === true ? undefined : answer;
    };
    const open = messages.flatMap((message) => message.images ?? []).filter((image) => !known.has(image));
    try {
      const result = await call(withoutPictures(messages, refused));
      for (const image of open) known.set(image, true);
      return result;
    } catch (err) {
      if (open.length === 0 || !refusesPictures(err)) throw err;
      const reason = `The provider of the model turned the request down: ${err.message.replace(/\s+/g, ' ').slice(0, 300)}`;
      const result = await call(withoutPictures(messages, (image) => (open.includes(image) ? reason : refused(image))));
      for (const image of open) known.set(image, reason);
      return result;
    }
  }
}
