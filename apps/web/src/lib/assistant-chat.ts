/** Where a chat opens: at the message a link leads to, and the assistant's at the first one that nobody has seen. What was in sight there counts as read. */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { markAssistantRead, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord } from '@goodvibes/contracts';
import { callOf } from './sequential-passkey.ts';
import { tellAssistantEnd, useAssistant } from './assistant-state.ts';
import type { ChatScroll } from './chat-scroll.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';
import { useAskedFor } from './use-navigation-target.ts';

/** This far below the upper edge stands the message the chat opens at. */
const TOP_PX = 14;
/** Of a message at the lower edge so much has to be in sight. */
const SEEN_PX = 24;
/** While somebody scrolls, what is in sight is noted this often. */
const NOTE_MS = 200;

/** A person can see this window now. */
const isInFrontNow = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus();

function useIsInFront(): boolean {
  const [isInFront, setInFront] = useState(isInFrontNow);
  useEffect(() => {
    const say = (): void => setInFront(isInFrontNow());
    say();
    window.addEventListener('focus', say);
    window.addEventListener('blur', say);
    document.addEventListener('visibilitychange', say);
    return () => {
      window.removeEventListener('focus', say);
      window.removeEventListener('blur', say);
      document.removeEventListener('visibilitychange', say);
    };
  }, []);
  return isInFront;
}

export function useOpeningPlace({ client, isConnected, sessionId, isAssistants, messages, olderCount, isLoading, scroll, rowsRef }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly sessionId: string | undefined;
  readonly isAssistants: boolean;
  readonly messages: readonly MessageRecord[];
  readonly olderCount: number;
  readonly isLoading: boolean;
  readonly scroll: Pick<ChatScroll, 'boxRef' | 'goTo' | 'isAtEnd'>;
  /** The drawn rows by message id. */
  readonly rowsRef: RefObject<Readonly<Record<string, HTMLElement | null>>>;
}): {
  /** The message it opens at is further back than what is loaded. */
  readonly wantsOlder: boolean;
  readonly onScroll: () => void;
} {
  const [target, setTarget] = useState<{ readonly sessionId: string; readonly id: string }>();
  useAskedFor('chat', ({ tab, id }) => { if (id) setTarget({ sessionId: tab, id }); });
  const wanted = target?.sessionId === sessionId ? target?.id : undefined;
  const isThere = wanted !== undefined && messages.some(({ id }) => id === wanted);
  useEffect(() => {
    if (wanted === undefined || isLoading) return;
    if (isThere) scroll.goTo(wanted, '', TOP_PX);
    if (isThere || olderCount === 0) setTarget(undefined);
  }, [wanted, isThere, isLoading, olderCount]);

  const here = useAssistant();
  const state = isAssistants && here?.state?.chat?.sessionId === sessionId ? here?.state : undefined;
  const unread = state?.unread ?? 0;
  const isInFront = useIsInFront();
  const written = useMemo(
    () => (isAssistants ? messages.filter(({ role, isSummary, deliveryState }) => role === 'assistant' && !isSummary && deliveryState !== 'streaming') : []),
    [isAssistants, messages],
  );
  /** Something was written that the messages here don't have yet. */
  const isBehind = state?.last !== undefined && state.last.at > (messages.at(-1)?.createdAt ?? 0);
  const isTooShort = unread > written.length && olderCount > 0;

  /** Was in sight while somebody could see it, also while it was still being written. */
  const seen = useRef(new Set<string>());
  /** Up to where the service was told. */
  const told = useRef<string>(undefined);
  const isOpening = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const note = (): void => {
    timer.current = undefined;
    const box = scroll.boxRef.current?.getBoundingClientRect();
    if (!box || !isInFrontNow()) return;
    let last: string | undefined;
    const isUnread = new Set(written.slice(-unread).map(({ id }) => id));
    for (const { id, role } of messages) {
      const row = role === 'assistant' ? rowsRef.current[id]?.getBoundingClientRect() : undefined;
      if (!row || row.height === 0 || row.bottom <= box.top || row.top > box.bottom - SEEN_PX) continue;
      seen.current.add(id);
      if (isUnread.has(id)) last = id;
    }
    if (!client || !here || unread === 0 || last === undefined || last === told.current) return;
    told.current = last;
    // By itself, so nobody is asked for a passkey. When it fails, the next look says it again.
    markAssistantRead(callOf(unwrapStepUpRawClient(client)), last).then(here.put, () => { told.current = undefined; });
  };
  const latest = useRef(note);
  latest.current = note;
  const isShown = state !== undefined;
  // A chat that something else stands in front of has no height
  useEffect(() => (isShown ? tellAssistantEnd(() => isInFrontNow() && scroll.isAtEnd() && (scroll.boxRef.current?.offsetHeight ?? 0) > 0) : undefined), [isShown]);
  const noteSoon = (): void => {
    timer.current ??= setTimeout(() => latest.current(), NOTE_MS);
  };

  useEffect(() => {
    isOpening.current = true;
    return () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    };
  }, [sessionId, isInFront]);
  useEffect(() => {
    if (!state || !isInFront || !isConnected || isLoading || isBehind || isTooShort || wanted !== undefined) return;
    const box = scroll.boxRef.current;
    const first = unread > 0 ? written.slice(-unread).find(({ id }) => !seen.current.has(id)) : undefined;
    if (box && first && (isOpening.current || scroll.isAtEnd())) {
      const row = rowsRef.current[first.id];
      if (!row || row.getBoundingClientRect().top < box.getBoundingClientRect().top) scroll.goTo(first.id, '', TOP_PX);
    }
    isOpening.current = false;
    // The rows it has just gone to are still to be drawn
    noteSoon();
  }, [state === undefined, isInFront, isConnected, isLoading, isBehind, isTooShort, wanted, unread, messages]);

  return {
    wantsOlder: (wanted !== undefined && !isThere) || (isTooShort && isInFront),
    onScroll: () => { if (isAssistants) noteSoon(); },
  };
}
