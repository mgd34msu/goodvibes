/** Works out the change of one large file, or the text of a large page, in a thread of its own, while the conversations go on. */
import type { WebPageText } from '@goodvibes/documents/html-text';
import { doAtOnce } from '@goodvibes/sandbox';
import { changeBytes, restoreBytes, type ChangedFile, type FileChange, type RestoredFile } from './changed-bytes.ts';
import type { EditSite, SiteDecision } from './edit-match.ts';
import { pageText, type PageBytes } from './page-text.ts';
import type { ChangeToTakeBack } from './undo-change.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/** A change to make, or one to take back. `bytes`: what the file holds now. Or a page to read. */
export type ChangeRequest =
  | { readonly change: FileChange; readonly bytes: Bytes; readonly isKept: boolean }
  | { readonly takeBack: ChangeToTakeBack; readonly path: string; readonly bytes: Bytes | undefined }
  | { readonly page: PageBytes };

export type ChangeAnswer =
  | { readonly asked: EditSite }
  | { readonly changed: ChangedFile | string }
  | { readonly restored: RestoredFile | string }
  | { readonly read: WebPageText }
  | { readonly problem: string };

/** Whether the decision model is sure of the place that was asked about, or why it did not say. */
export interface SiteAnswer {
  readonly isIntended: SiteDecision;
}

declare const self: {
  onmessage: ((event: MessageEvent<ChangeRequest | SiteAnswer>) => void) | null;
  postMessage(answer: ChangeAnswer, handedOver?: readonly ArrayBuffer[]): void;
};

let decided: ((isIntended: SiteDecision) => void) | undefined;
const ask = (site: EditSite): Promise<SiteDecision> => new Promise((resolve) => {
  decided = resolve;
  self.postMessage({ asked: site });
});

/** The memory of the new content, and of the old one when it is kept, is handed over and not copied. */
async function answer(request: ChangeRequest): Promise<void> {
  if ('page' in request) return self.postMessage({ read: doAtOnce(pageText(request.page)) });
  if ('takeBack' in request) {
    const restored = restoreBytes(request.path, request.takeBack, request.bytes);
    return self.postMessage({ restored }, typeof restored === 'string' ? [] : [restored.bytes.buffer]);
  }
  const changed = await changeBytes(request.change, request.bytes, ask, request.isKept);
  if (typeof changed === 'string') return self.postMessage({ changed });
  const { bytes, kept } = changed;
  self.postMessage({ changed }, kept ? [bytes.buffer, kept.before.buffer] : [bytes.buffer]);
}

self.onmessage = ({ data }) => {
  if ('isIntended' in data) decided?.(data.isIntended);
  else void answer(data).catch((err: unknown) => self.postMessage({ problem: err instanceof Error ? err.message : String(err) }));
};
