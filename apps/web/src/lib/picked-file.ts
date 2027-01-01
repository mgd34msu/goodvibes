import type { FileAtHand } from '@goodvibes/client-runtime/chunked-file-transfer';
import { blobAsBase64 } from './file-bytes.ts';

/** A file the person has picked, to be sent in pieces. */
export const fileAtHand = (file: File): FileAtHand => ({
  name: file.name,
  sizeBytes: file.size,
  read: (from, to) => blobAsBase64(file.slice(from, to), file.name),
});
