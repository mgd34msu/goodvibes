/**
 * The one way a saved session replaces the live conversation.
 *
 * `resumeSessionCore` is the routine: every command that opens a saved session
 * (`/session resume`, `/load`, Enter in `/sessions`, the session picker and
 * browser, the start-up resume flags, a headless `--continue`) runs it, so the
 * saved model is re-resolved through the live provider registry, rewind anchors and footer usage are restored and the
 * session's agent records replace the live list, whichever command was typed.
 * `loadSavedSessionIntoLive` is the same routine behind the refusals a command
 * needs (a running turn, a session another terminal holds open).
 *
 * Callers own what is theirs alone: printing the outcome, and the publication
 * of the resumed session (last-session pointer, shared session, hooks).
 *
 * What waits for a session (the owner's answers to questions it asked while it
 * was closed) is handed to it at the end of the routine, through the listener
 * the app registered for its conversation with {@link whenSessionOpens}, so a
 * headless run has it before its first request.
 *
 * A session that left a crash snapshot newer than its saved copy is handed,
 * once it is open, to what the app registered with `whenCrashSnapshotFound`
 * (session-crash-offer.ts): the interactive apps offer the restore, a headless
 * resume applies it. A session that crashed before its first save has only
 * the snapshot; opening it is restoring it.
 */
import type { SessionBranches, SessionManager, SessionMeta } from '@goodvibes/engine/platform/platform/sessions';
import type { SessionSurface } from '@goodvibes/engine/platform/platform/runtime/operations';
import type { TerminalConversationManager as ConversationManager } from './terminal-conversation.js';
import { restoreTurnAnchors } from '@goodvibes/engine/platform/platform/rewind';
import { restoreWorkTreeFolds } from './work-tree-wiring.js';
import { logger, summarizeError } from '@goodvibes/engine/platform/platform/utils';
import {
  claimSessionHere,
  closeSessionHere,
  findSessionCrashSnapshot,
  isSessionOpenElsewhere,
  moveSessionHere,
  type SessionCrashSnapshot,
} from '@goodvibes/engine/platform/platform/runtime/operations';
import { crashSnapshotHandlerFor, type CrashSnapshotHandler, type CrashSnapshotHandling } from './session-crash-offer.js';
/** Runs when a saved session becomes the live one in `conversation`; awaited by the resume routine. */
export type SessionOpenedListener = (sessionId: string) => Promise<unknown>;

const sessionOpenedListeners = new WeakMap<object, SessionOpenedListener>();

/**
 * Register what to do when a saved session is opened into `conversation`
 * (every resume path: `/session resume`, `/load`, the pickers, start-up and
 * headless resume flags). One listener per conversation; registering again
 * replaces it. Returns the unregister function.
 */
export function whenSessionOpens(conversation: object, listener: SessionOpenedListener): () => void {
  sessionOpenedListeners.set(conversation, listener);
  return () => {
    if (sessionOpenedListeners.get(conversation) === listener) sessionOpenedListeners.delete(conversation);
  };
}

export interface SessionResumeRuntime {
  sessionId: string;
  model: string;
  provider: string;
}
export interface SessionResumeDeps {
  /**
   * The session store. The resume opens the session for writing before it
   * reads it, so a session another terminal has open is refused here, with
   * what to do, and not at this terminal's first save.
   */
  readonly sessionManager: Pick<SessionManager, 'load' | 'save' | 'openForWriting' | 'closeForWriting'>;
  readonly conversation: ConversationManager;
  readonly runtime: SessionResumeRuntime;
  /**
   * The app's declare-once session-storage handle. Both resume seams pass the
   * SAME one the runtime writes through, so the anchor sidecar this routine
   * reads is guaranteed to be the file the live session actually wrote, the
   * scope can no longer be re-guessed per seam. A shell with no session
   * storage (a test harness) omits it; nothing is read from sidecars then.
   */
  readonly surface?: SessionSurface | undefined;
  /**
   * Reselects the saved model through the live provider registry. On success
   * the runtime names the selected model; on failure (a saved model may no
   * longer exist here) the runtime keeps the registry's current model, the
   * one that answers, and the outcome carries a warning saying so. Omit (a
   * harness with no registry) to take the saved id directly.
   */
  readonly selectModel?:
    | ((model: string) => Promise<{
        readonly registryKey: string;
        readonly providerId: string;
      }>)
    | undefined;
  readonly hydrateSessionUsage?: (() => void) | undefined;
  readonly canResume?: (() => boolean) | undefined;
  /**
   * Runs once the resume can no longer be refused, immediately before the
   * transcript is replaced: the place for side effects that must not happen
   * when the resume is refused (revoking a pending offer, for example).
   */
  readonly beforeRestore?: (() => void) | undefined;
  /**
   * The live agent list. When given, the session's saved agent records replace
   * it once the transcript is committed, so every command that opens a session
   * brings its agents back the same way.
   */
  readonly agents?: SessionAgentRecordSink | undefined;
}
/** The agent records saved with a session. */
export type SavedAgentRecords = ReturnType<SessionManager['load']>['agentRecords'];
/** What the resume needs from the agent manager to restore a session's agent records. */
export interface SessionAgentRecordSink {
  clear(): void;
  importState(records: SavedAgentRecords): void;
}
export interface SessionResumeOutcome {
  readonly meta: SessionMeta;
  /** Messages in the saved session. */
  readonly savedMessageCount: number;
  /** The agent records saved with the session. */
  readonly agentRecords: SavedAgentRecords;
  /** How many of them replaced the live agent list (0 when no agent list was given). */
  readonly agentRecordsRestored: number;
  readonly resumedMessageCount: number;
  readonly restoredAnchorCount: number;
  /** Steps after the transcript was committed that failed; the resume itself stands. */
  readonly warnings?: readonly string[] | undefined;
  /** Lines for the person about what the resume left out (a damaged side branch); empty when nothing was. */
  readonly notices: readonly string[];
  /** Set when the session had a crash snapshot newer than its saved copy: what the app did with it. */
  readonly crashSnapshot?: CrashSnapshotHandling | undefined;
}
/**
 * The canonical resume sequence: load, reset + restore the conversation,
 * restore rewind anchors and agent records, reselect the model and hydrate
 * footer usage.
 */
export async function resumeSessionCore(sessionId: string, deps: SessionResumeDeps): Promise<SessionResumeOutcome> {
  if (deps.canResume?.() === false) throw new Error('A turn is still running. Wait before resuming a session.');
  // Opened for writing before anything is read: a session another terminal
  // has open is refused here (SessionOpenElsewhereError, saying what to do),
  // with nothing loaded and the live session left as it was.
  const previousSessionId = deps.runtime.sessionId;
  deps.sessionManager.openForWriting(sessionId);
  const handleCrash = crashSnapshotHandlerFor(deps.conversation);
  // Looked for only when the app has someone to tell: one `stat` when the session left no snapshot.
  const crash = handleCrash && deps.surface ? findSessionCrashSnapshot(deps.surface, sessionId) : null;
  if (crash && handleCrash && !crash.hasSavedCopy) {
    return openCrashSnapshotOnly(sessionId, crash, handleCrash, deps).catch((error: unknown) => {
      if (deps.runtime.sessionId !== sessionId) reopenPreviousSession(previousSessionId, sessionId, deps);
      throw error;
    });
  }
  let loaded: ReturnType<SessionManager['load']>;
  let leftOut: ReturnType<typeof restoreSessionConversation>;
  try {
    loaded = deps.sessionManager.load(sessionId);
    // Nothing below yields until the transcript and its identity are committed,
    // so no turn or other resume can slip in between the check and the commit.
    deps.beforeRestore?.();
    leftOut = restoreSessionConversation(sessionId, {
      meta: loaded.meta,
      messages: loaded.messages,
      ...(loaded.branches ? { branches: loaded.branches } : {}),
      ...(loaded.tree ? { tree: loaded.tree } : {}),
    }, deps.conversation, deps.runtime, deps.surface);
  } catch (error) {
    // Not opened: this terminal goes back to holding the session it still shows.
    if (deps.runtime.sessionId !== sessionId) reopenPreviousSession(previousSessionId, sessionId, deps);
    throw error;
  }
  const { meta, messages, agentRecords } = loaded;
  // Without a provider registry to select through (a harness), the saved model
  // and provider move with the committed transcript. With one, the runtime
  // names the saved model only once the registry has selected it below, since
  // the registry's current model is the one that answers the next turn.
  if (!deps.selectModel) {
    if (meta.provider) deps.runtime.provider = meta.provider;
    if (meta.model) deps.runtime.model = meta.model;
  }
  const warnings: string[] = [];
  const attempt = <Result>(what: string, run: () => Result, fallback: (message: string) => Result): Result => {
    try {
      return run();
    } catch (error) {
      logger.warn(`session resume: ${what} failed`, { sessionId, error: summarizeError(error) });
      const message = summarizeError(error);
      warnings.push(`${what} failed: ${message}`);
      return fallback(message);
    }
  };
  // Restore this session's message-anchored rewind anchors from its sidecar
  // so /checkpoint rewind works identically before and after the resume, the in-memory
  // registry is process-local, so a fresh process starts with none for the
  // loaded session.
  const surface = deps.surface;
  const restoredAnchorCount = surface ? attempt('restoring rewind anchors', () => restoreTurnAnchors(sessionId, surface), () => 0) : 0;
  // The session's agent records replace the live list with the transcript.
  const agentRecordsRestored = deps.agents
    ? attempt('restoring agent records', () => {
        deps.agents?.clear();
        if (agentRecords.length > 0) deps.agents?.importState(agentRecords);
        return agentRecords.length;
      }, () => 0)
    : 0;
  // The saved model is re-resolved through the live provider registry only now:
  // selecting it changes the registry's current model, which a refused resume
  // must never do. It applies only while the resumed session is still the live one.
  if (meta.model && deps.selectModel) {
    try {
      const selected = await deps.selectModel(meta.model);
      if (deps.runtime.sessionId === sessionId) {
        deps.runtime.model = selected.registryKey;
        deps.runtime.provider = selected.providerId;
      }
    } catch (error) {
      // A saved model may no longer exist here: the runtime keeps naming the
      // registry's current model, the one that will answer, and the person is told.
      const reason = summarizeError(error);
      logger.warn('session resume: the saved model could not be selected', { sessionId, model: meta.model, error: reason });
      warnings.push(`The saved model ${meta.model} could not be selected here (${reason}); this session continues on ${deps.runtime.model}`);
    }
  }
  // Hydrate the footer's token counters from the resumed history now, before
  // the caller renders.
  attempt('restoring footer usage', () => deps.hydrateSessionUsage?.(), () => undefined);
  // The saved copy is open; a crash snapshot newer than it holds what the
  // saved copy does not, so the app offers it (or, headless, applies it) now.
  const crashSnapshot = crash && handleCrash && deps.runtime.sessionId === sessionId
    ? attempt<CrashSnapshotHandling | undefined>('offering the crash snapshot', () => handleCrash(crash), () => undefined)
    : undefined;
  await handOverWhatWaited(sessionId, deps);
  return {
    meta,
    savedMessageCount: messages.length,
    agentRecords,
    agentRecordsRestored,
    resumedMessageCount: deps.conversation.getMessageCount(),
    restoredAnchorCount,
    ...(warnings.length ? { warnings } : {}),
    notices: describeLeftOutBranches(leftOut),
    ...(crashSnapshot !== undefined ? { crashSnapshot } : {}),
  };
}

/**
 * A resume that opened `sessionId` for writing and then did not open it: the
 * terminal holds the session it still shows again, and lets go of the one it
 * did not open. When another terminal took the previous one meanwhile, this
 * terminal holds neither, and its next save of the previous one is refused
 * with what to do.
 */
function reopenPreviousSession(previousSessionId: string, sessionId: string, deps: SessionResumeDeps): void {
  if (previousSessionId === sessionId) return;
  try {
    if (previousSessionId) {
      deps.sessionManager.openForWriting(previousSessionId);
      return;
    }
  } catch (error) {
    logger.warn('session resume: the session this terminal shows could not be held again', { sessionId: previousSessionId, error: summarizeError(error) });
  }
  deps.sessionManager.closeForWriting();
}

/** What waited for this session while it was closed goes into its conversation now, before the next request; a failure leaves it waiting for the next open. */
async function handOverWhatWaited(sessionId: string, deps: SessionResumeDeps): Promise<void> {
  const opened = sessionOpenedListeners.get(deps.conversation);
  if (!opened || deps.runtime.sessionId !== sessionId) return;
  try {
    await opened(sessionId);
  } catch (error) {
    logger.warn('session resume: handing over what waited for the session failed', { sessionId, error: summarizeError(error) });
  }
}

/**
 * Open a session that crashed before its first save: the crash snapshot is its
 * only copy, so opening it is restoring it. A headless resume applies it here;
 * an interactive app offers it and the open stops with the reason, since there
 * is nothing else to load until the person answers.
 */
async function openCrashSnapshotOnly(
  sessionId: string,
  crash: SessionCrashSnapshot,
  handleCrash: CrashSnapshotHandler,
  deps: SessionResumeDeps,
): Promise<SessionResumeOutcome> {
  deps.beforeRestore?.();
  const handling = handleCrash(crash);
  if (handling !== 'applied' || deps.runtime.sessionId !== sessionId) {
    throw new Error(handling === 'offered'
      ? `Session ${sessionId} was never saved: its only copy is a crash snapshot, which is offered for restore now. Restore it there; nothing else was loaded.`
      : `Session ${sessionId} was never saved and its crash snapshot was not restored, so there is nothing to open. The snapshot is still on disk.`);
  }
  try {
    deps.hydrateSessionUsage?.();
  } catch (error) {
    logger.warn('session resume: restoring footer usage failed', { sessionId, error: summarizeError(error) });
  }
  await handOverWhatWaited(sessionId, deps);
  const meta: SessionMeta = {
    title: deps.conversation.title || crash.info.title,
    model: deps.runtime.model,
    provider: deps.runtime.provider,
    timestamp: crash.info.timestamp,
    titleSource: deps.conversation.getTitleSource(),
  };
  return {
    meta,
    savedMessageCount: 0,
    agentRecords: [],
    agentRecordsRestored: 0,
    resumedMessageCount: deps.conversation.getMessageCount(),
    restoredAnchorCount: 0,
    notices: [],
    crashSnapshot: handling,
  };
}
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { clearTurnAnchors, getTurnAnchors, persistTurnAnchors, recordTurnAnchor } from '@goodvibes/engine/platform/platform/rewind';
import { saveWorkTreeFolds } from './work-tree-fold-store.js';
import { readConversationMessageSnapshots } from './conversation-message-snapshot.js';
import type { ConversationMessageSnapshot } from '@goodvibes/engine/platform/platform/core';
export function copySessionSidecars(
  source: string,
  destination: string,
  conversation: ConversationManager,
  surface?: SessionSurface | undefined,
): void {
  if (source === destination) return;
  clearTurnAnchors(destination);
  for (const anchor of getTurnAnchors(source)) recordTurnAnchor(destination, anchor);
  if (!surface) return;
  if (getTurnAnchors(destination).length === 0) rmSync(join(surface.sessionsDir, `${destination}.anchors.json`), { force: true });
  else persistTurnAnchors(destination, surface);
  saveWorkTreeFolds(surface.sessionsDir, destination, conversation.workTree.foldState(), conversation.workTree.turnOutcomes());
}
/** A saved side branch a restore could not read, and why. */
export interface LeftOutBranch {
  readonly name: string;
  readonly reason: string;
}

/**
 * The saved side branches this build can read. A damaged one is left out and
 * named in `leftOut`; it must not stop the session's own transcript from
 * resuming. Show `leftOut` with {@link describeLeftOutBranches}.
 */
export function readSavedBranches(
  sessionId: string,
  saved: SessionBranches,
): { readonly branches: Record<string, ConversationMessageSnapshot[]>; readonly leftOut: readonly LeftOutBranch[] } {
  const branches: Record<string, ConversationMessageSnapshot[]> = {};
  const leftOut: LeftOutBranch[] = [];
  for (const [name, messages] of Object.entries(saved.branches)) {
    try {
      branches[name] = readConversationMessageSnapshots(messages);
    } catch (error) {
      const reason = summarizeError(error);
      logger.warn('session resume: a saved branch could not be read and was left out', { sessionId, branch: name, error: reason });
      leftOut.push({ name, reason });
    }
  }
  return { branches, leftOut };
}

/** One line per left-out branch, worded the same in every terminal app. */
export function describeLeftOutBranches(leftOut: readonly LeftOutBranch[]): string[] {
  return leftOut.map(({ name, reason }) =>
    `Side branch "${name}" was left out of the restore because it could not be read (${reason}). `
      + 'The rest of the session was restored; the next save of this session is written without that branch.');
}

/**
 * What a resume left out or could not recover, one line each, worded the same
 * in every command that opens a saved session: damaged side branches, recovery
 * steps that failed after the transcript was committed. Empty when the resume
 * restored everything.
 */
export function describeResumeShortfalls(outcome: Pick<SessionResumeOutcome, 'notices' | 'warnings'>): string[] {
  return [
    ...outcome.notices,
    ...(outcome.warnings ?? []).map((warning) => `${warning}; the loaded conversation stands.`),
  ];
}
function restoreSessionConversation(
  sessionId: string,
  loaded: {
    readonly messages: readonly object[];
    readonly meta: SessionMeta;
    readonly branches?: SessionBranches | undefined;
    readonly tree?: import('@goodvibes/engine/platform/platform/sessions').SessionTreeState | undefined;
  },
  conversation: ConversationManager,
  runtime: Pick<SessionResumeRuntime, 'sessionId'>,
  surface?: SessionSurface | undefined,
): readonly LeftOutBranch[] {
  const saved = loaded.branches ? readSavedBranches(sessionId, loaded.branches) : undefined;
  // Read before the live conversation is cleared: a saved message this build
  // cannot read refuses the restore with the live conversation untouched.
  const messages = readConversationMessageSnapshots(loaded.messages);
  conversation.resetAll();
  conversation.fromJSON({
    messages,
    title: loaded.meta.title,
    titleSource: loaded.meta.titleSource,
    ...(saved && loaded.branches ? { branches: saved.branches, currentBranch: loaded.branches.currentBranch } : {}),
    ...(loaded.tree ? { tree: loaded.tree } : {}),
  });
  if (surface) restoreWorkTreeFolds(conversation, surface.sessionsDir, sessionId);
  conversation.rebuildHistory();
  const previousSessionId = runtime.sessionId;
  runtime.sessionId = sessionId;
  // What is in memory now is what the store holds, so no crash snapshot is due.
  markConversationDurable(conversation, sessionId, 'store');
  if (surface) moveLiveSessionArtifacts(surface, previousSessionId, sessionId);
  return saved?.leftOut ?? [];
}

// ─── The live session's crash snapshot and identity ─────────────────────────
//
// A crash snapshot is written only while the conversation holds something its
// session's store does not; the conversation's revision counter is how a writer
// tells (one integer compare). Every write of the conversation, a store save or
// a snapshot, records the revision it wrote here, keyed by the conversation
// object, so the turn wiring, the minute timer and the exit path of one terminal
// share one answer without being wired to each other.

/** A conversation that counts its own changes. */
export interface RevisionedConversation {
  readonly revisionSource: { revision(): number };
}

/** Where the conversation was last written: its session's store, or a crash snapshot. */
export type DurableCopy = 'store' | 'snapshot';

const durableCopies = new WeakMap<object, { readonly revision: number; readonly sessionId: string; readonly copy: DurableCopy }>();

/** Record that `conversation`, as it is now, is on disk for `sessionId` (`copy` says where). */
export function markConversationDurable(conversation: RevisionedConversation, sessionId: string, copy: DurableCopy): void {
  durableCopies.set(conversation, { revision: conversation.revisionSource.revision(), sessionId, copy });
}

/** True when `conversation` changed since it was last written for `sessionId`, or was never written. */
export function conversationChangedSinceDurable(conversation: RevisionedConversation, sessionId: string): boolean {
  const last = durableCopies.get(conversation);
  return last === undefined || last.sessionId !== sessionId || last.revision !== conversation.revisionSource.revision();
}

/**
 * The session lock follows a change of the live session id (a resume, a fork,
 * `/session save <name>`, a recovery restore, `--continue`): `to` is held here
 * before `from` is let go, so a second terminal neither takes `from` for open
 * nor `to` for closed. Only this process's own hold on `from` is given up; a
 * terminal that took `from` over keeps its own.
 *
 * `from`'s crash snapshot is not touched: the writers delete it at every
 * successful save, so one still on disk holds something `from`'s store does
 * not (a save that failed, a change made outside a turn) and is offered at the
 * next launch like any other unsaved work.
 */
export function moveLiveSessionArtifacts(surface: SessionSurface, from: string, to: string): void {
  moveSessionHere(surface, from, to);
}

/** What `loadSavedSessionIntoLive` needs from the shell that runs it. */
export interface LoadSavedSessionDeps {
  readonly conversation: ConversationManager;
  readonly runtime: SessionResumeRuntime;
  readonly surface?: SessionSurface | undefined;
  /** Re-resolves the saved model through the live provider registry; see {@link SessionResumeDeps.selectModel}. */
  readonly selectModel?: SessionResumeDeps['selectModel'];
  readonly hydrateSessionUsage?: (() => void) | undefined;
  /** The live agent list the session's saved agent records replace. */
  readonly agents?: SessionAgentRecordSink | undefined;
  /** True while a turn is still appending to the live conversation; a load is refused then. */
  readonly isGenerating?: (() => boolean) | undefined;
  /** Runs after the live conversation and identity moved to the loaded session. */
  readonly afterSwitch?: ((sessionId: string) => void) | undefined;
  /**
   * Runs when the load passed its refusal checks and then failed to read or
   * restore the saved session (the error is rethrown after it). Refusals do not call it.
   */
  readonly recoveryFailed?: ((sessionId: string, error: unknown) => void) | undefined;
  /**
   * `--force`: ask the terminal that has the session open to save it and let go,
   * resolving once it has (session-handover.ts `requestSessionHandover`).
   * Absent where this terminal has no daemon to ask through; a forced load is refused then.
   */
  readonly requestHandover?: ((sessionId: string) => Promise<void>) | undefined;
}

export interface LoadedSavedSession extends SessionResumeOutcome {
  readonly name: string;
  /** Messages now in the conversation. */
  readonly messageCount: number;
}

/** Options of {@link loadSavedSessionIntoLive}. */
export interface LoadSavedSessionOptions {
  /** Have the terminal that has the session open save it and hand it over (`/session resume <id> --force`). */
  readonly force?: boolean | undefined;
}

/**
 * `resumeSessionCore` behind the refusals a command needs (`/session resume`, `/load`,
 * the `/sessions` list, the session picker). It refuses while a turn runs and refuses a
 * session another running terminal has open (`/session resume <name> --force` has
 * that terminal save it and hand it over first); the routine then reads and validates the saved
 * messages before touching the live conversation and switches the session identity, so
 * later autosaves go to the loaded session. The session lock moves with the identity
 * (moveLiveSessionArtifacts) so a second terminal sees the new session as open right away.
 * Throws with the reason when the load does not happen; the live conversation is
 * untouched then.
 */
export async function loadSavedSessionIntoLive(
  deps: LoadSavedSessionDeps,
  sessionManager: SessionResumeDeps['sessionManager'],
  name: string,
  options: LoadSavedSessionOptions = {},
): Promise<LoadedSavedSession> {
  if (deps.isGenerating?.()) {
    throw new Error('A turn is still running. Stop it with Esc or let it finish, then load the session.');
  }
  const surface = deps.surface;
  const openElsewhere = (): Error => new Error(
    `Session ${name} is open in another running terminal: loading it here would fork its live state. `
      + `Continue it there, or run \`/resume ${name} --force\` to have that terminal save it and hand it over to this one.`,
  );
  // Two terminals saving one session overwrite each other's turns. The quick probe refuses without waiting; the
  // claim then takes the session's lock before anything is installed, so two terminals loading it at once cannot
  // both get it (the probe alone left the load window open). A forced load first asks the terminal holding the
  // session to save it and let go (session-handover.ts), and claims it only once it is free: one writer at a time.
  let claimed = false;
  if (surface && name !== deps.runtime.sessionId) {
    if (isSessionOpenElsewhere(surface, name)) {
      if (!options.force) throw openElsewhere();
      if (!deps.requestHandover) {
        throw new Error(`Session ${name} is open in another running terminal, and this terminal cannot ask it to let go. Close it there, then resume it here.`);
      }
      await deps.requestHandover(name);
    }
    if (!(await claimSessionHere(surface, name))) throw openElsewhere();
    claimed = true;
  }
  let outcome: SessionResumeOutcome;
  try {
    outcome = await resumeSessionCore(name, {
      sessionManager,
      conversation: deps.conversation,
      runtime: deps.runtime,
      surface,
      selectModel: deps.selectModel,
      hydrateSessionUsage: deps.hydrateSessionUsage,
      canResume: () => !deps.isGenerating?.(),
      agents: deps.agents,
    });
  } catch (error) {
    // The load did not happen: the claim taken for it is given back (the live session keeps its own).
    if (surface && claimed && deps.runtime.sessionId !== name) closeSessionHere(surface, name);
    deps.recoveryFailed?.(name, error);
    throw error;
  }
  deps.afterSwitch?.(name);
  return { ...outcome, name, messageCount: outcome.resumedMessageCount };
}
