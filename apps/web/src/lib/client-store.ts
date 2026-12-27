import { createContext, useContext, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  backgroundWorkLine,
  createInitialClientState,
  elsewhereLine,
  isStopping,
  suggestedNextMessage,
  type ClientRuntimeState,
  type ConnectionState,
  type GoodVibesClient,
  type MessageHere,
} from '@goodvibes/client-runtime';
import type {
  ApprovalRecord,
  AutonomyLevel,
  DriverId,
  DriverStatusRecord,
  FleetNodeRecord,
  MessageRecord,
  NextMessageSuggestion,
  OneUseSecretPromptRecord,
  PermissionMode,
  PreviewTargetRecord,
  ProjectRecord,
  QueuedMessageRecord,
  SessionNote,
  SessionRecord,
  TurnUsage,
} from '@goodvibes/contracts';
import { isReplyNote, MCP_APP_NOTE } from '@goodvibes/contracts/message-parts';
import { MISSING_OWN_TURN_NOTE } from '@goodvibes/contracts/own-turn';

const EMPTY_MESSAGES: readonly MessageRecord[] = Object.freeze([]);
const EMPTY_QUEUED: readonly QueuedMessageRecord[] = Object.freeze([]);
const EMPTY_NOTES: readonly SessionNote[] = Object.freeze([]);

type StoreListener = () => void;

function hasStructuralChange(prev: ClientRuntimeState, next: ClientRuntimeState): boolean {
  return (
    prev.connection !== next.connection
    || prev.rights !== next.rights
    || prev.lastError !== next.lastError
    || prev.permissionMode !== next.permissionMode
    || prev.autonomyLevel !== next.autonomyLevel
    || prev.defaultDriver !== next.defaultDriver
    || prev.providerDrivers !== next.providerDrivers
    || prev.drivers !== next.drivers
    || prev.projects !== next.projects
    || prev.sessions !== next.sessions
    || prev.loadedSessions !== next.loadedSessions
    || prev.approvals !== next.approvals
    || prev.pendingSecretPrompts !== next.pendingSecretPrompts
    || prev.suspendedBySession !== next.suspendedBySession
    || prev.fleet !== next.fleet
    || prev.previews !== next.previews
    || prev.deletedAtCursorBySession !== next.deletedAtCursorBySession
  );
}

/**
 * Granular reactive store wrapping a live `GoodVibesClient` instance.
 *
 * - Coalesces high-frequency streaming deltas (`messagesBySession`, `thinkingByMessage`,
 *   `ptyOutputById`, `cursor`) behind a single `requestAnimationFrame` flush so rapid token
 *   streams never trigger cascading root re-renders.
 * - Flushes structural state transitions (`connection`, `sessions`, `approvals`, `fleet`,
 *   `permissionMode`, etc.) immediately so UI gates and approval cards stay responsive.
 * - Exposes `subscribe` / `getSnapshot` for `useSyncExternalStore` slice selectors.
 */
export class ClientStore {
  private state: ClientRuntimeState;
  private readonly listeners = new Set<StoreListener>();
  private client: GoodVibesClient | null = null;
  private clientUnsub: (() => void) | null = null;
  private rafId: number | null = null;
  private pendingNotify = false;

  constructor(initialState: ClientRuntimeState = createInitialClientState()) {
    this.state = initialState;
  }

  readonly subscribe = (listener: StoreListener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): ClientRuntimeState => {
    return this.state;
  };

  getClient(): GoodVibesClient | null {
    return this.client;
  }

  private cancelScheduledFlush(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
    this.pendingNotify = false;
  }

  private emitNow(): void {
    this.cancelScheduledFlush();
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private scheduleCoalescedEmit(): void {
    if (this.pendingNotify) return;
    if (typeof requestAnimationFrame !== 'function') {
      this.emitNow();
      return;
    }
    this.pendingNotify = true;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      this.pendingNotify = false;
      for (const listener of [...this.listeners]) {
        listener();
      }
    });
  }

  /** Force any coalesced streaming notification to flush immediately. */
  flushSync(): void {
    if (this.pendingNotify) {
      this.emitNow();
    }
  }

  /** Replace the snapshot explicitly (e.g., on sign-out or reconnect reset). */
  setState(next: ClientRuntimeState, immediate = true): void {
    const prev = this.state;
    if (Object.is(prev, next)) return;
    this.state = next;
    if (immediate || hasStructuralChange(prev, next)) {
      this.emitNow();
    } else {
      this.scheduleCoalescedEmit();
    }
  }

  /** Bind the store to a new `GoodVibesClient` (or `null` to detach). */
  setClient(nextClient: GoodVibesClient | null): void {
    if (this.client === nextClient && this.clientUnsub !== null) {
      return;
    }
    this.clientUnsub?.();
    this.clientUnsub = null;
    this.cancelScheduledFlush();
    this.client = nextClient;

    if (!nextClient) {
      return;
    }

    this.state = nextClient.getState();
    this.emitNow();
    this.clientUnsub = nextClient.subscribeState((next) => {
      if (this.client !== nextClient) return;
      this.setState(next, false);
    });
  }

  dispose(): void {
    this.clientUnsub?.();
    this.clientUnsub = null;
    this.client = null;
    this.cancelScheduledFlush();
  }
}

export const ClientStoreContext = createContext<ClientStore | null>(null);

export function useActiveClientStore(): ClientStore | null {
  return useContext(ClientStoreContext);
}

/**
 * Subscribe to a granular slice of `ClientStore` via `useSyncExternalStore`.
 * When `isEqual` is provided, structurally identical derived slices return the previous
 * reference so the consuming component does not re-render.
 */
export function useClientStore<T>(
  store: ClientStore,
  selector: (state: ClientRuntimeState) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const cachedRef = useRef<{ readonly hasValue: boolean; readonly value: T }>({
    hasValue: false,
    value: undefined as T,
  });

  const getSelectedSnapshot = (): T => {
    const next = selector(store.getSnapshot());
    if (cachedRef.current.hasValue && isEqual(cachedRef.current.value, next)) {
      return cachedRef.current.value;
    }
    cachedRef.current = { hasValue: true, value: next };
    return next;
  };

  return useSyncExternalStore(store.subscribe, getSelectedSnapshot, getSelectedSnapshot);
}

export function useClientState(store: ClientStore): ClientRuntimeState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}

export function useConnectionState(store: ClientStore): ConnectionState {
  return useClientStore(store, (s) => s.connection);
}

export function useLastError(store: ClientStore): string | undefined {
  return useClientStore(store, (s) => s.lastError);
}

export function useSessionList(store: ClientStore): readonly SessionRecord[] {
  return useClientStore(store, (s) => s.sessions);
}

export function useProjectList(store: ClientStore): readonly ProjectRecord[] {
  return useClientStore(store, (s) => s.projects);
}

export function usePendingApprovals(store: ClientStore): readonly ApprovalRecord[] {
  return useClientStore(store, (s) => s.approvals);
}

export function usePendingSecretPrompts(store: ClientStore): readonly OneUseSecretPromptRecord[] {
  return useClientStore(store, (s) => s.pendingSecretPrompts);
}

export function useFleet(store: ClientStore): readonly FleetNodeRecord[] {
  return useClientStore(store, (s) => s.fleet);
}

export function usePreviews(store: ClientStore): readonly PreviewTargetRecord[] {
  return useClientStore(store, (s) => s.previews);
}

export interface ClientPermissionSlice {
  readonly permissionMode: PermissionMode;
  readonly autonomyLevel: AutonomyLevel;
}

export function usePermissionState(store: ClientStore): ClientPermissionSlice {
  return useClientStore(
    store,
    (s) => ({ permissionMode: s.permissionMode, autonomyLevel: s.autonomyLevel }),
    (a, b) => a.permissionMode === b.permissionMode && a.autonomyLevel === b.autonomyLevel,
  );
}

export interface ClientDriverSlice {
  readonly defaultDriver: DriverId;
  readonly drivers: readonly DriverStatusRecord[];
  readonly providerDrivers: Readonly<Record<string, DriverId>>;
}

export function useDriverState(store: ClientStore): ClientDriverSlice {
  return useClientStore(
    store,
    (s) => ({
      defaultDriver: s.defaultDriver,
      drivers: s.drivers,
      providerDrivers: s.providerDrivers,
    }),
    (a, b) =>
      a.defaultDriver === b.defaultDriver
      && a.drivers === b.drivers
      && a.providerDrivers === b.providerDrivers,
  );
}

export function useHasCursor(store: ClientStore): boolean {
  return useClientStore(store, (s) => s.cursor > 0);
}

export function useSessionMessages(
  store: ClientStore,
  sessionId: string | undefined,
): readonly MessageHere[] {
  return useClientStore(store, (s) => (sessionId ? (s.messagesBySession[sessionId] ?? EMPTY_MESSAGES) : EMPTY_MESSAGES));
}

export function useIsSessionLoaded(store: ClientStore, sessionId: string | undefined): boolean {
  return useClientStore(store, (s) => sessionId !== undefined && s.loadedSessions?.[sessionId] === true);
}

/** Whether a session is here as it is now, and not as it was before the connection was gone for a while. */
export function useIsSessionCurrent(store: ClientStore, sessionId: string | undefined): boolean {
  return useClientStore(store, (s) =>
    sessionId !== undefined && s.loadedSessions?.[sessionId] === true && s.behindSessions?.[sessionId] !== true);
}

/** How many messages of a session come before the loaded ones. */
export function useOlderMessageCount(store: ClientStore, sessionId: string | undefined): number {
  return useClientStore(store, (s) => (sessionId ? (s.olderMessagesBySession?.[sessionId] ?? 0) : 0));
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

export function useMessagesBySession(
  store: ClientStore,
): Readonly<Record<string, readonly MessageRecord[]>> {
  return useClientStore(store, (s) => s.messagesBySession);
}
