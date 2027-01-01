/** What the terminal keeps of chats on this computer: how each was left, and what is not sent in it yet. Also the mails that are not sent yet. */
import { join } from 'node:path';
import type { KeptOfChat } from '@goodvibes/client-runtime';
import { FilesBeside } from '../async-file-writer.ts';
import { DraftImages } from './draft-images.ts';
import { LiveDrafts, type UnsentText } from './live-draft.ts';
import { UnsentMails } from './mail-drafts.ts';
import { WorkTreeFoldStore } from './work-tree.ts';

export interface KeptChats {
  /** Writes what the others keep. */
  readonly files: FilesBeside;
  readonly foldStore: WorkTreeFoldStore;
  readonly draftImages: DraftImages;
  readonly live: LiveDrafts;
  readonly unsentMails: UnsentMails;
}

export function openKeptChats(dataDir: string, unsentOf: (sessionId: string) => UnsentText): KeptChats {
  const files = new FilesBeside();
  return {
    files,
    foldStore: new WorkTreeFoldStore(join(dataDir, 'worktree-folds.json')),
    draftImages: new DraftImages(join(dataDir, 'unsent-images')),
    live: new LiveDrafts(join(dataDir, 'being-written'), files, unsentOf),
    unsentMails: new UnsentMails(join(dataDir, 'unsent-mails'), files),
  };
}

export const keptOfChats = ({ foldStore, live }: KeptChats): readonly KeptOfChat[] => [...foldStore.kept(), ...live.kept()];

/** Deletes what is kept of these chats. Returns the ids of those nothing is left of. */
export function forgetKept({ files, foldStore, live, draftImages }: KeptChats, gone: readonly KeptOfChat[]): readonly string[] {
  if (gone.length === 0) return [];
  files.order(foldStore.forget(gone));
  // What there still is was written in the same chat of another service.
  const left = new Set(foldStore.kept().map(({ sessionId }) => sessionId));
  const sessionIds = [...new Set(gone.map(({ sessionId }) => sessionId))].filter((id) => !left.has(id));
  for (const one of gone) files.order(() => live.forget(one));
  for (const id of sessionIds) files.order(() => draftImages.forget(id));
  return sessionIds;
}

const nothingWritten = (service?: string): UnsentText => ({ draft: { text: '', cursor: 0, pasteBlocks: [] }, unanswered: [], service });

/** Whether something of a chat is kept here, such as a text that is not sent. */
export const isKeptHere = (dataDir: string, sessionId: string): boolean =>
  keptOfChats(openKeptChats(dataDir, () => nothingWritten())).some((one) => one.sessionId === sessionId);

/** A service is gone for good, with its chats and mails. What was typed for them goes as well. */
export async function forgetServiceHere(dataDir: string, service: string): Promise<void> {
  const kept = openKeptChats(dataDir, () => nothingWritten(service));
  const gone = keptOfChats(kept).filter((one) => one.service === service);
  kept.files.order(() => kept.live.forgetService(service));
  kept.unsentMails.forgetService(service);
  forgetKept(kept, gone);
  await kept.files.soFar();
}
