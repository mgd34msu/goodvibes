import { useEffect, useRef, useState, type RefObject } from 'react';
import { useSessionNotes } from '../lib/chat-state.ts';
import { useClientStore, useOlderMessageCount, useSessionMessages, type ClientStore } from '../lib/client-store.ts';
import { ReadChat, type ChatText } from '../lib/screen-reader-announcements.ts';

/** A screen reader takes the words when they come up. Whoever goes through the page later would find them a second time below the chat. */
const LEFT_THERE_MS = 10_000;

/** The open chat as it was when it was opened: with nothing in it when it was just made here. */
export interface OpenedChat extends ChatText {
  readonly chatId: string;
  /** Since when it shows the branch it does. */
  readonly switchedAt: number | undefined;
}

/** A chat that was made by sending a message of another one again, and that message in it. */
export interface SentAgain {
  readonly chatId: string;
  readonly messageId: string | undefined;
}

interface Line {
  readonly key: number;
  readonly text: string;
}

/** What was in a chat before the message that was sent again. */
function beforeMessage({ messages, notes }: ChatText, messageId: string | undefined): ChatText {
  const at = messages.findIndex(({ id }) => id === messageId);
  if (at === -1) return { messages, notes };
  const since = new Set<string | undefined>(messages.slice(at).map(({ id }) => id));
  return { messages: messages.slice(0, at), notes: notes.filter(({ afterMessageId }) => !since.has(afterMessageId)) };
}

/** Tells a screen reader of the replies in the open chat. The list of messages can't: it changes with every word. */
export function ScreenReaderAnnouncer({ store, chatId, isCurrent, openedRef, sentAgainRef }: {
  readonly store: ClientStore;
  readonly chatId: string | undefined;
  /** Whether the chat is here as it is now. */
  readonly isCurrent: boolean;
  readonly openedRef: RefObject<OpenedChat | undefined>;
  readonly sentAgainRef: RefObject<SentAgain | undefined>;
}) {
  const messages = useSessionMessages(store, chatId);
  const notes = useSessionNotes(store, chatId);
  const olderCount = useOlderMessageCount(store, chatId);
  const switchedAt = useClientStore(store, (known) => (chatId === undefined ? undefined : known.switchedAtCursorBySession?.[chatId]));
  const readRef = useRef<{ readonly opened: OpenedChat; switchedAt: number | undefined; messages: ChatText['messages']; text: ReadChat }>(undefined);
  const lineCount = useRef(0);
  const [lines, setLines] = useState<readonly Line[]>([]);

  useEffect(() => {
    const opened = openedRef.current;
    if (!opened || opened.chatId !== chatId || !isCurrent) return;
    const now = { messages, notes };
    let read = readRef.current;
    if (read?.opened !== opened) {
      const again = sentAgainRef.current;
      sentAgainRef.current = undefined;
      const there = again?.chatId === chatId ? beforeMessage(opened, again.messageId) : opened;
      read = { opened, switchedAt: opened.switchedAt, messages: opened.messages, text: new ReadChat(there) };
      readRef.current = read;
    }
    const isSwitched = read.switchedAt !== switchedAt;
    // It shows other messages from now on. Until they are here, those from before stay.
    if (isSwitched && read.messages === messages) return;
    if (isSwitched || read.text.isFarBehind(messages, olderCount)) read.text = new ReadChat(now, read.text);
    read.switchedAt = switchedAt;
    read.messages = messages;
    const more = read.text.next(now).map((text) => ({ key: lineCount.current++, text }));
    if (more.length === 0) return;
    setLines((shown) => [...shown, ...more]);
    setTimeout(() => setLines((shown) => shown.filter((line) => !more.includes(line))), LEFT_THERE_MS);
  }, [chatId, switchedAt, isCurrent, messages, notes, olderCount]);

  return <div className="gv-read-out" aria-live="polite">{lines.map(({ key, text }) => <div key={key}>{text}</div>)}</div>;
}
