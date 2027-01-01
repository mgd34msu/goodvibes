/**
 * Saves a chat with its agents, files and folders as one file, which the app then gets in pieces. A file can be passed on,
 * so the words in it are without the details of the person that an export leaves out as well.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { firstChars, noSuchChat, unrefTimer, type HandoffContextEdit } from '@goodvibes/contracts';
import { redactExportInSteps, redactExportText, type ExportRedactionContext } from '@goodvibes/redaction';
import { doInSteps, removeTree } from '@goodvibes/sandbox';
import { packHandoffRepository, type PackedHandoffRepository } from '@goodvibes/vcs-git';
import { readPieceAt, type FilePart } from './file-upload-chunks.ts';
import { buildDefaultExportRedactionContext } from './auth-principals.ts';
import { foldersToWrite, writeChat, type WordsOfChat } from './chat-file.ts';
import { cleanMessageInSteps, cleanValue, cleanWithFiles } from './export-redaction.ts';
import type { DaemonContext } from './daemon-context.ts';
import { containment, describeHandoffFolders, handoffTree, staysBehind, type FileHere } from './handoff-folders.ts';
import { cleanMemory } from './tool-memory-transfer.ts';

const MAX_NAME_CHARS = 80;
/** What no app has asked for after so long is deleted: the app was closed before it had all of it. */
const GIVEN_UP_AFTER_MS = 24 * 60 * 60_000;

export interface SavedChat {
  /** Names it for `piece` and `drop`. */
  readonly file: string;
  /** What to call it on the device of the person. */
  readonly name: string;
  readonly sizeBytes: number;
  /** What is not in it. */
  readonly warnings: readonly string[];
}

export interface ChatSaves {
  readonly save: (sessionId: string, opts: { readonly includeGit: boolean; readonly signal?: AbortSignal | undefined }) => Promise<SavedChat>;
  readonly piece: (file: string, offset: number) => Promise<FilePart>;
  /** Removes a file that nobody needs any more. */
  readonly drop: (file: string) => Promise<void>;
}

function wordsWithoutOwner(ctx: ExportRedactionContext): WordsOfChat {
  const short = (text: string): string => redactExportText(text, ctx);
  const long = (text: string): Promise<string> => doInSteps(redactExportInSteps(text, ctx));
  const edits = (contextEdits: readonly HandoffContextEdit[]): HandoffContextEdit[] => contextEdits.map(({ replacementContent, reason, ...edit }) => ({
    ...edit,
    ...(replacementContent === undefined ? {} : { replacementContent: short(replacementContent) }),
    ...(reason === undefined ? {} : { reason: short(reason) }),
  }));
  return {
    head: ({ sessions, folders, ...rest }) => ({
      ...rest,
      sessions: sessions.map(({ session, contextEdits, security, instructions, memory, ...one }) => ({
        ...one,
        ...(instructions === undefined ? {} : { instructions: short(instructions) }),
        ...(memory ? { memory: cleanMemory(memory, ctx) } : {}),
        session: cleanValue(session, ctx),
        contextEdits: edits(contextEdits),
        security: cleanValue(security, ctx),
      })),
      // What finds the folders again stays as it is.
      folders: {
        ...folders,
        sessions: Object.fromEntries(Object.entries(folders.sessions).map(([id, { checkpoints, ...session }]) => [id, {
          ...session,
          checkpoints: checkpoints.map((checkpoint) => ({ ...checkpoint, label: short(checkpoint.label) })),
        }])),
      },
    }),
    entry: async (entry) => {
      switch (entry.kind) {
        case 'summary': {
          const { lineage, left, ...summary } = entry.summary;
          return {
            ...entry,
            summary: {
              ...summary,
              ...(lineage ? { lineage: cleanValue(lineage, ctx) } : {}),
              ...(left ? { left: { ...left, contextEdits: edits(left.contextEdits) } } : {}),
            },
          };
        }
        case 'output': return { ...entry, text: await long(entry.text) };
        case 'message': return { ...entry, message: await doInSteps(cleanMessageInSteps(entry.message, ctx)) };
        case 'branch': return { ...entry, summary: await long(entry.summary) };
        case 'note': return { ...entry, note: { ...entry.note, text: await long(entry.note.text) } };
        case 'queued': {
          const { content, ...queued } = entry.queued;
          return { ...entry, queued: { ...cleanWithFiles(queued, ctx), content: await long(content) } };
        }
        case 'model': {
          const messages: typeof entry.part.messages = [];
          for (const { content, written, toolCalls, seen, ...message } of entry.part.messages) {
            messages.push({
              ...message,
              ...(content === undefined ? {} : { content: await long(content) }),
              ...(written === undefined ? {} : { written: await long(written) }),
              ...(toolCalls ? { toolCalls: toolCalls.map((call) => ({ ...call, arguments: short(call.arguments) })) } : {}),
              ...(seen ? { seen: seen.map(({ path, ...one }) => ({ ...one, ...(path === undefined ? {} : { path: short(path) }) })) } : {}),
            });
          }
          return { ...entry, part: { ...entry.part, messages } };
        }
        default: return entry;
      }
    },
  };
}

function fileNameOf(title: string): string {
  const name = firstChars(title.replace(/[\s\p{Cc}\\/:*?"<>|]+/gu, ' ').replace(/^[. ]+/, ''), MAX_NAME_CHARS).trim();
  return `${name || 'Chat'}.goodvibes.jsonl`;
}

export function createChatSaves(daemon: DaemonContext): ChatSaves {
  const { sink } = daemon;
  const savesDir = join(daemon.dataDir, 'saved-chats');
  const saves = new Map<string, { readonly path: string; givenUp: ReturnType<typeof setTimeout> }>();
  // Nobody comes back for what was saved before the start.
  const isCleared = removeTree(savesDir).catch(() => {});

  const drop = async (file: string): Promise<void> => {
    clearTimeout(saves.get(file)?.givenUp);
    if (saves.delete(file)) await removeTree(join(savesDir, file));
  };
  const giveUpLater = (file: string): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => void drop(file).catch(() => {}), GIVEN_UP_AFTER_MS);
    unrefTimer(timer);
    return timer;
  };

  return {
    drop,
    save: async (sessionId, { includeGit, signal }) => {
      const sessions = handoffTree(sink.listSessions(), sessionId);
      const [root] = sessions;
      if (!root) throw noSuchChat();
      await isCleared;

      const file = randomUUID();
      const folder = join(savesDir, file);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      try {
        const described = await describeHandoffFolders(daemon, sessions, { includeGit });
        const packed = new Map<string, PackedHandoffRepository>();
        const bundles = new Map<string, readonly FileHere[]>();
        for (const { key, worktrees } of described.repositories) {
          signal?.throwIfAborted();
          const outFile = join(folder, `${key}.bundle`);
          const one = await packHandoffRepository(worktrees, { ...containment(daemon), signal, outFile, at: root.createdAt, leaveOut: staysBehind(daemon) });
          packed.set(key, one);
          bundles.set(key, one.bundleSha256 === undefined ? [] : [{ sha256: one.bundleSha256, sizeBytes: one.bundleByteLength, path: outFile }]);
        }
        const path = join(folder, 'chat.jsonl');
        const toWrite = { sessions, ...foldersToWrite(described, packed, bundles) };
        const ctx = buildDefaultExportRedactionContext({ profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [] });
        const { file: { sizeBytes }, warnings } = await writeChat(daemon, toWrite, path, { isWhole: true, words: wordsWithoutOwner(ctx), signal });
        // The lines hold them now.
        for (const bundle of toWrite.bundles) await rm(bundle.path);
        signal?.throwIfAborted();
        saves.set(file, { path, givenUp: giveUpLater(file) });
        return { file, name: fileNameOf(redactExportText(root.title, ctx)), sizeBytes, warnings: [...new Set(warnings)] };
      } catch (err) {
        await removeTree(folder).catch(() => {});
        throw err;
      }
    },
    piece: async (file, offset) => {
      const saved = saves.get(file);
      if (!saved) throw new Error('This file is not here any more. Save the chat once more.');
      clearTimeout(saved.givenUp);
      saved.givenUp = giveUpLater(file);
      return readPieceAt(saved.path, offset);
    },
  };
}
