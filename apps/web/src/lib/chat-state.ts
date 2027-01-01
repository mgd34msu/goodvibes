/** What an open chat takes from the state besides its messages. The rest of the page starts without it. */
import { useMemo } from 'react';
import { backgroundWorkLine, elsewhereLine, isStopping, suggestedNextMessage } from '@goodvibes/client-runtime';
import type { NextMessageSuggestion, QueuedMessageRecord, SessionNote, TurnUsage } from '@goodvibes/contracts';
import { isReplyNote, MCP_APP_NOTE } from '@goodvibes/contracts/message-parts';
import { MISSING_OWN_TURN_NOTE } from '@goodvibes/contracts/unprompted-turn';
import { useClientStore, type ClientStore } from './client-store.ts';

const EMPTY_QUEUED: readonly QueuedMessageRecord[] = Object.freeze([]);
const EMPTY_NOTES: readonly SessionNote[] = Object.freeze([]);

export function useIsSessionLoaded(store: ClientStore, sessionId: string | undefined): boolean {
  return useClientStore(store, (s) => sessionId !== undefined && s.loadedSessions?.[sessionId] === true);
}

/** Whether a session is here as it is now, and not as it was before the connection was gone for a while. */
export function useIsSessionCurrent(store: ClientStore, sessionId: string | undefined): boolean {
  return useClientStore(store, (s) =>
    sessionId !== undefined && s.loadedSessions?.[sessionId] === true && s.behindSessions?.[sessionId] !== true);
}

export function useSessionNotes(store: ClientStore, sessionId: string | undefined): readonly SessionNote[] {
  return useClientStore(store, (s) => (sessionId ? (s.notesBySession?.[sessionId] ?? EMPTY_NOTES) : EMPTY_NOTES));
}

export function useSessionQueued(
  store: ClientStore,
  sessionId: string | undefined,
): readonly QueuedMessageRecord[] {
  return useClientStore(store, (s) => (sessionId ? (s.queuedBySession[sessionId] ?? EMPTY_QUEUED) : EMPTY_QUEUED));
}

/** The notes kept in a session, by the message they are shown after; without one before the first message. */
export function useReplyNotes(store: ClientStore, sessionId: string | undefined): ReadonlyMap<string | undefined, readonly SessionNote[]> {
  const notes = useClientStore(store, (s) => (sessionId ? s.notesBySession?.[sessionId] : undefined));
  return useMemo(() => {
    const byMessage = new Map<string | undefined, SessionNote[]>();
    for (const note of notes ?? []) {
      // These have a row of their own, or are only for the terminal.
      if (note.id.startsWith(MISSING_OWN_TURN_NOTE) || note.text.startsWith(MCP_APP_NOTE)) continue;
      const known = byMessage.get(note.afterMessageId);
      if (!known) byMessage.set(note.afterMessageId, [note]);
      else if (!isReplyNote(note) || !known.some(({ text }) => text === note.text)) known.push(note);
    }
    return byMessage;
  }, [notes]);
}

export function useSessionLastUsage(
  store: ClientStore,
  sessionId: string | undefined,
): TurnUsage | undefined {
  return useClientStore(store, (s) => (sessionId ? s.lastUsageBySession[sessionId] : undefined));
}

export function useSuggestedNextMessage(store: ClientStore, sessionId: string | undefined): NextMessageSuggestion | undefined {
  return useClientStore(store, (s) => (sessionId ? suggestedNextMessage(s, sessionId) : undefined));
}

export function useIsStopping(store: ClientStore, sessionId: string | undefined): boolean {
  return useClientStore(store, (s) => sessionId !== undefined && isStopping(s, sessionId));
}

export function useBackgroundWorkLine(store: ClientStore, sessionId: string | undefined): string | undefined {
  return useClientStore(store, (s) => (sessionId ? backgroundWorkLine(s, sessionId) : undefined));
}

export function useElsewhereLine(store: ClientStore, sessionId: string | undefined): string | undefined {
  return useClientStore(store, (s) => (sessionId ? elsewhereLine(s, sessionId) : undefined));
}

export function useThinkingByMessage(store: ClientStore): Readonly<Record<string, string>> {
  return useClientStore(store, (s) => s.thinkingByMessage);
}
