/** Takes in a chat that GoodVibes on another computer gave out as a file. */
import { bytesToHex, sha256End, sha256Start, sha256Take } from '@goodvibes/relay-protocol';
import type { ProgramRpcCall } from './program-models.ts';

/** What the service takes in one piece. */
const PIECE_BYTES = 192 * 1024;
/** What is hashed here before the page gets its turn again. */
const HASHED_AT_ONCE = 1024 * 1024;

async function checksumOf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  // A browser only has its own over https or on this computer itself.
  if (globalThis.crypto?.subtle) return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  const state = sha256Start();
  let at = 0;
  for (; bytes.byteLength - at > HASHED_AT_ONCE; at += HASHED_AT_ONCE) {
    sha256Take(state, bytes.subarray(at, at + HASHED_AT_ONCE));
    await new Promise((resolve) => setTimeout(resolve));
  }
  return bytesToHex(sha256End(state, bytes.subarray(at), bytes.byteLength));
}

function inBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A chat with its sub-agents and files goes over in pieces, with a checksum of the whole. */
async function takeInPieces(call: ProgramRpcCall, text: string): Promise<void> {
  const bytes = new TextEncoder().encode(text);
  const sha256 = await checksumOf(bytes);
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
