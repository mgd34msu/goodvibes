/**
 * The parts of the program the reader of pictures and PDFs opens itself, such as a decoder. What is packed into a compiled
 * program can be opened by nothing else, and the reader runs as a process of its own: it asks for those.
 */
declare const self: { postMessage(message: { readonly wants: string }): void };

const waiting = new Map<string, (file: ArrayBuffer) => void>();

export const isPacked = (path: string): boolean => path.startsWith('/$bunfs/') || path.startsWith('B:/~BUN/');

export function partOfProgram(path: string): Promise<ArrayBuffer> {
  if (!isPacked(path)) return Bun.file(path).arrayBuffer();
  return new Promise((resolve) => {
    waiting.set(path, resolve);
    self.postMessage({ wants: path });
  });
}

/** What was asked for has come. */
export function takePart({ path, file }: { readonly path: string; readonly file: Uint8Array }): void {
  waiting.get(path)?.(file.slice().buffer);
  waiting.delete(path);
}
