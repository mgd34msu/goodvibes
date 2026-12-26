/** Sound without anything before it: one channel, 16 bits each, `PCM_RATE` in a second. The parts of a dictation may come like that. */
export const PCM = 'audio/pcm';
export const PCM_RATE = 16_000;

/** What stands before one channel of 16-bit sound in a WAV file. */
export function wavHeader(dataBytes: number, sampleRate: number): Uint8Array<ArrayBuffer> {
  const head = new Uint8Array(44);
  const view = new DataView(head.buffer);
  const write = (at: number, text: string): void => { for (let i = 0; i < text.length; i += 1) head[at + i] = text.charCodeAt(i); };
  write(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  write(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  // Plain numbers, one channel
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, dataBytes, true);
  return head;
}
