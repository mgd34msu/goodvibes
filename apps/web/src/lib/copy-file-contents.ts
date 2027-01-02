/** Copying what a file holds that is not text itself: a picture as a picture, and a document as its words. */
import type { PdfWords } from '@goodvibes/documents/pdf';
import { safeCopyText } from './copy-text.ts';
import type { AskAboutPdf } from './pdf-viewer-state.ts';

/** Over plain http from another device, browsers only copy text. */
export const canCopyPictures = (): boolean => typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function';

/** Browsers allow it only right after a press, so they get what is still being made as a promise. */
async function copyOnceMade(type: 'image/png' | 'text/plain', content: Promise<Blob>): Promise<boolean> {
  content.catch(() => {});
  try {
    await navigator.clipboard.write([new ClipboardItem({ [type]: content })]);
    return true;
  } catch {
    // Rejects with the reason when it could not be made.
    await content;
    return false;
  }
}

/** Copies a picture as large as it is, as PNG, which every program takes. */
export function copyPicture(picture: HTMLImageElement): Promise<boolean> {
  return copyOnceMade('image/png', new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = picture.naturalWidth;
    canvas.height = picture.naturalHeight;
    canvas.getContext('2d')?.drawImage(picture, 0, 0);
    canvas.toBlob((png) => (png ? resolve(png) : reject(new Error('This browser has not enough memory for it.'))), 'image/png');
  }));
}

/** Copies a text that is still being read. Rejects with the reason when it can't be read. */
export async function copyTextOnceRead(text: Promise<string>): Promise<boolean> {
  const isCopied = canCopyPictures() && await copyOnceMade('text/plain', text.then((words) => new Blob([words], { type: 'text/plain' })));
  return isCopied || safeCopyText(await text);
}

const PAGES_AT_ONCE = 50;

/** The words on all pages of a PDF, which the service reads. */
export async function textOfPdf(ask: AskAboutPdf): Promise<string> {
  const { length: count } = (await ask<{ readonly pages: readonly unknown[] }>({})).pages;
  const texts: string[] = [];
  while (texts.length < count) {
    const first = texts.length + 1;
    const { pages } = await ask<{ readonly pages: readonly (readonly PdfWords[])[] }>({ words: { first, last: Math.min(count, first + PAGES_AT_ONCE - 1) } });
    if (pages.length === 0) throw new Error(`Page ${first} can't be read.`);
    for (const words of pages) texts.push(words.map(([text, , , , , , isLineEnd]) => (isLineEnd ? `${text}\n` : text)).join('').trim());
  }
  const text = texts.filter(Boolean).join('\n\n');
  if (!text) throw new Error('There is no text in this file.');
  return text;
}
