/** Reads pictures in a thread of its own, which can be ended in the middle of the work. */
import { decodePictures } from './picture-decoders.ts';
import type { Picture } from './pictures.ts';

export interface MediaRequest {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export type MediaAnswer = { readonly pictures: readonly Picture[] } | { readonly error: string };

declare const self: {
  onmessage: ((event: MessageEvent<MediaRequest>) => void) | null;
  postMessage(answer: MediaAnswer, transfer?: Transferable[]): void;
};

// The decoders print what they find odd about a file.
console.log = () => {};
console.error = () => {};

self.onmessage = ({ data }) => {
  void decodePictures(data.mimeType, data.bytes).then(
    (pictures) => self.postMessage({ pictures }),
    (err: unknown) => self.postMessage({ error: err instanceof Error ? err.message : String(err) }),
  );
};
