/** Chats as files, whatever their size: saves one, and takes in one that GoodVibes here or on another computer gave out. */
import { sendInPieces, type Arrived, type Caller, type FileAtHand, type LargeFileHooks } from './large-files.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { isUnknownMethod, newIdempotencyKey } from './rpc-error.ts';

export interface SavedChat {
  /** What to call the file. */
  readonly name: string;
  readonly sizeBytes: number;
  /** What is not in it. */
  readonly warnings: readonly string[];
}

/** Gives a chat with its agents and files to `take`, in Base64, one piece after the other. */
export async function saveChat(
  client: Caller,
  /** `includeGit`: with the files and the history of its folders. */
  chat: { readonly sessionId: string; readonly includeGit: boolean },
  take: (dataBase64: string) => void,
  /** `onPacked`: the service has all of it in one file, which comes now. */
  { onPacked, onBytes, signal }: LargeFileHooks & { readonly onPacked?: ((saved: SavedChat) => void) | undefined } = {},
): Promise<SavedChat> {
  const { file, ...saved } = await client.call<SavedChat & { readonly file: string }>('session.handoff.save', chat, { signal, isShown: true }).catch((err: unknown) => {
    throw isUnknownMethod(err) ? new Error('GoodVibes on that computer is too old to save a chat this way. Update it there first.') : err;
  });
  onPacked?.(saved);
  try {
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const piece: { readonly dataBase64: string; readonly nextOffset?: number } = await client.call(
        'session.handoff.piece', { file, offset }, { isRepeatable: true, signal, isShown: true },
      );
      take(piece.dataBase64);
      offset = piece.nextOffset;
      onBytes?.(offset ?? saved.sizeBytes);
    }
  } finally {
    // The service needs it no more, whether all of it is here or not. Otherwise it goes at the next start.
    void client.call('session.handoff.piece', { file }, { isRepeatable: true, isShown: true }).catch(() => {});
  }
  return saved;
}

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
  await call('session.handoff.commit', { sha256 }, { idempotencyKey: newIdempotencyKey(), signal: hooks.signal, isShown: true });
}
