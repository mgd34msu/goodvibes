import {
  parseDocxDocument,
  parsePptxDocument,
  readXlsx,
  type Keeps,
  type OfficeKind,
  type ParsedDocxDocument,
  type ParsedPptxDocument,
  type ParsedXlsxDocument,
} from '@goodvibes/documents';

export type ParsedDocumentArtifact =
  | ParsedDocxDocument
  | ParsedXlsxDocument
  | ParsedPptxDocument;

/** While a large sheet is being read, the page gets the new rows about this often. */
const SHOWN_EVERY_MS = 250;
/** After so long the page gets a turn, so that it stays usable meanwhile. */
const TURN_MS = 12;

/** A small file can unpack to more than any computer can hold. One may take a quarter of the memory, as far as the browser says how much there is. */
function withinMemory(): Keeps {
  const gigabytes = 'deviceMemory' in navigator && typeof navigator.deviceMemory === 'number' ? navigator.deviceMemory : 4;
  // A character takes up to two bytes.
  let left = gigabytes * 2 ** 30 / 4 / 2;
  return (chars) => {
    left -= chars;
    if (left < 0) throw new Error('It takes more memory than this browser has for it.');
  };
}

/** Reads a file to show it. Of an Excel file `show` gets what there is so far, again and again. Rejects when `signal` ends it. */
export async function readDocument(
  kind: OfficeKind,
  bytes: Uint8Array,
  show: (document: ParsedDocumentArtifact) => void,
  signal: AbortSignal,
): Promise<void> {
  let turnAt = performance.now();
  const pause = (): Promise<void> | undefined => {
    if (performance.now() - turnAt < TURN_MS) return undefined;
    return new Promise((resolve) => {
      setTimeout(() => {
        turnAt = performance.now();
        resolve();
      });
    });
  };
  const options = { keeps: withinMemory(), signal, pause };
  if (kind !== 'xlsx') {
    show(await (kind === 'docx' ? parseDocxDocument : parsePptxDocument)(bytes, options));
    return;
  }
  let shownAt = -SHOWN_EVERY_MS;
  for await (const soFar of readXlsx(bytes, options)) {
    if (soFar.reading !== undefined && performance.now() - shownAt < SHOWN_EVERY_MS) continue;
    show(soFar);
    shownAt = performance.now();
  }
}
