/** Takes in a chat that GoodVibes on another computer gave out as a file, whatever its size. */
import { sendInPieces, type Arrived, type Caller, type FileAtHand, type LargeFileHooks } from './large-files.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { isUnknownMethod } from './rpc-error.ts';

/** `id` is the same for the same file. Sent once more after a stop, it goes on where it was. */
export async function takeInChat(
  client: Caller,
  /** Asks for the passkey when the host wants that. */
  call: ProgramRpcCall,
  file: FileAtHand & { readonly id: string },
  hooks: LargeFileHooks = {},
): Promise<void> {
  const { id, name, sizeBytes } = file;
  const { sha256 } = await sendInPieces<Arrived & { readonly sha256?: string }>(
    file,
    hooks,
    async (piece, options) => {
      const { files } = await client.call<{ readonly files: readonly [Arrived & { readonly sha256?: string }] }>(
        'session.handoff.files', { pieces: [{ file: id, name, sizeBytes, ...piece }] }, options,
      );
      return files[0];
    },
    (answer) => answer.sha256 !== undefined,
  ).catch((err: unknown) => {
    throw isUnknownMethod(err) ? new Error('GoodVibes on that computer is too old to take in a chat this way. Update it there first.') : err;
  });
  await call('session.handoff.commit', { sha256 }, { signal: hooks.signal });
}
