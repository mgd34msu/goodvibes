/** Takes in a chat that GoodVibes on another computer gave out as a file. */
import type { ProgramRpcCall } from './program-models.ts';

/** What the service takes in one piece. */
const PIECE_BYTES = 192 * 1024;

const inHex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

function inBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A chat with its sub-agents and files goes over in pieces, with a checksum of the whole. */
async function takeInPieces(call: ProgramRpcCall, text: string): Promise<void> {
  // A browser only has it where nobody on the way can change the page.
  if (!globalThis.crypto?.subtle) throw new Error('Taking in this chat needs a connection over https, or this computer itself.');
  const bytes = new TextEncoder().encode(text);
  const sha256 = inHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  const { transferId } = await call('session.handoff.init', {
    handoffId: `file_${sha256.slice(0, 32)}`,
    totalBytes: bytes.byteLength,
    totalChunks: Math.ceil(bytes.byteLength / PIECE_BYTES),
    sha256,
  }) as { readonly transferId: string };
  for (let index = 0; index * PIECE_BYTES < bytes.byteLength; index += 1) {
    const piece = bytes.subarray(index * PIECE_BYTES, (index + 1) * PIECE_BYTES);
    await call('session.handoff.chunk', { transferId, index, dataBase64: inBase64(piece) });
  }
  await call('session.handoff.commit', { transferId, sha256 });
}

export async function takeInChat(call: ProgramRpcCall, text: string): Promise<void> {
  const chat = JSON.parse(text) as unknown;
  if (typeof chat !== 'object' || chat === null || Array.isArray(chat)) throw new Error('This file holds no chat.');
  if ('bundle' in chat || 'version' in chat) return takeInPieces(call, text);
  await call('session.receiveHandoff', { ...chat });
}
