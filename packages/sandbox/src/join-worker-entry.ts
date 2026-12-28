/** The thread that puts a very long text together. It hands the text over as it is: nobody copies it once more. */

/** A piece of the text, or null when all of them are here. */
export type ToJoin = string | null;
/** Null for a piece, and in the end the whole text. */
export type Joined = string | null;

declare const self: {
  onmessage: ((event: MessageEvent<ToJoin>) => void) | null;
  postMessage(answer: Joined): void;
};

let pieces: string[] = [];

self.onmessage = ({ data }) => {
  if (data !== null) {
    pieces.push(data);
    self.postMessage(null);
    return;
  }
  const whole = pieces.join('');
  pieces = [];
  self.postMessage(whole);
};
