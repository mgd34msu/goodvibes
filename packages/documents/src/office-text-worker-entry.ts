/** Reads one Office file in a thread of its own, which can be ended when the file takes too long. */
import { readFile } from 'node:fs/promises';
import { inBackground } from '@goodvibes/sandbox/in-thread';
import { officeText } from './office-text.ts';
import type { OfficeKind } from './office.ts';

export interface OfficeTextRequest {
  /** Where the file is, or the file itself. */
  readonly file: string | Uint8Array;
  readonly kind: OfficeKind;
}

/** `isRejected`: the file itself is at fault, so another try gives the same. */
export type OfficeTextAnswer = { readonly text: string } | { readonly error: string; readonly isRejected: boolean };

declare const self: {
  onmessage: ((event: MessageEvent<OfficeTextRequest>) => void) | null;
  postMessage(answer: OfficeTextAnswer): void;
};

self.onmessage = ({ data }) => {
  const fail = (isRejected: boolean) => (err: unknown): void => {
    self.postMessage({ error: err instanceof Error ? err.message : String(err), isRejected });
  };
  const { file } = data;
  void (typeof file === 'string' ? inBackground(() => readFile(file)) : Promise.resolve(file)).then(
    (bytes) => officeText(data.kind, bytes, inBackground).then((text) => self.postMessage({ text }), fail(true)),
    fail(false),
  );
};
