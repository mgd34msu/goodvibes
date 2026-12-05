import type { OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import { invokeOperator, requestJson, scopedPlatform } from './transport';

// ─── Companion chat ──────────────────────────────────────────────────────────

/**
 * Regenerate (companion.chat.messages.retry): the prior response and any turns after it
 * are superseded, kept and flagged, never deleted; `supersededMessageIds` is that retained
 * history and `turnStarted` says whether a new turn is streaming back.
 */
export type CompanionRegenerateResult = OperatorMethodOutput<'companion.chat.messages.retry'>;

/**
 * Edit-and-branch (companion.chat.messages.edit): the edited user message and everything
 * after it are superseded; `messageId` is the new active user message, `editedFrom` the original.
 */
export type CompanionEditResult = OperatorMethodOutput<'companion.chat.messages.edit'>;

/**
 * Another version of a turn put on the conversation (companion.chat.branches.switch). Written
 * by hand until the regenerated contract carries the method; its declaration is in the
 * daemon's method catalog (method-catalog-control-companion.ts).
 */
export interface CompanionBranchSwitched {
  readonly sessionId: string;
  readonly messageId: string;
  readonly switched: boolean;
  readonly supersededMessageIds: readonly string[];
  readonly restoredMessageIds: readonly string[];
}

/** A file removed from a sent message (companion.chat.attachments.remove); written by hand the same way. */
export interface CompanionAttachmentRemoved {
  readonly sessionId: string;
  readonly messageId: string;
  readonly artifactId: string;
  readonly name: string;
  readonly removed: boolean;
  readonly alreadyRemoved?: boolean;
  readonly messageIds: readonly string[];
}

/**
 * One hit of `chat.messages.search` (companion.chat.messages.search): the chat, the
 * message, a snippet around the match and when it was written. The daemon matches
 * message text across every chat in one scan, newest first, paged by `nextCursor`.
 */
export interface CompanionMessageSearchHit {
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly messageId: string;
  readonly role: string;
  readonly snippet: string;
  readonly createdAt: number;
}

export interface CompanionMessageSearchInput {
  readonly query: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly includeClosed?: boolean;
}

export interface CompanionMessageSearchResult {
  readonly query: string;
  readonly items: readonly CompanionMessageSearchHit[];
  readonly total: number;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

/** Input for `chat.messages.edit`: the replacement text is required here, where the contract also accepts `body` or attachments alone. */
export interface CompanionEditInput {
  readonly content: string;
  readonly attachments?: readonly { artifactId: string; label?: string }[];
  readonly metadata?: Record<string, unknown>;
}

export const chatClient = {
  sessions: {
    create: (input?: OperatorMethodInput<'companion.chat.sessions.create'>, signal?: AbortSignal, idempotencyKey?: string) =>
      invokeOperator('companion.chat.sessions.create', input, signal, idempotencyKey),
    get: (sessionId: string) => invokeOperator('companion.chat.sessions.get', { sessionId }),
    list: (input?: OperatorMethodInput<'companion.chat.sessions.list'>) => invokeOperator('companion.chat.sessions.list', input),
    update: (sessionId: string, input: Parameters<typeof scopedPlatform.chat.sessions.update>[1]) =>
      invokeOperator('companion.chat.sessions.update', { sessionId, ...input }),
    // delete: App.tsx's delete flow does not take this reply as proof the record is
    // gone; it reconciles against a re-fetch (includeClosed:true).
    delete: (sessionId: string) => invokeOperator('companion.chat.sessions.delete', { sessionId }),
    // close: a genuinely NEW, distinct soft-close verb for companion chat
    // (companion.chat.sessions.close), separate from delete, see the
    // EXTRA_METHOD_ROUTES header comment for its capability-availability caveat on an
    // older daemon. Companion delete now requires the session to already be closed
    // (409 SESSION_ACTIVE otherwise), so App.tsx's delete flow calls this first,
    // tolerating a "not available yet" failure (isMethodUnavailableError) rather than
    // treating it as fatal, an older daemon's delete route still works exactly as it
    // always did (soft-close-only), which the reconcile step then honestly reports.
    close: (sessionId: string) => invokeOperator('companion.chat.sessions.close', { sessionId }),
    // reopen: a closed chat accepts messages again; `reopened: false` when it was open.
    reopen: (sessionId: string, signal?: AbortSignal) =>
      invokeOperator('companion.chat.sessions.reopen', { sessionId }, signal),
  },
  messages: {
    create: (sessionId: string, input: Parameters<typeof scopedPlatform.chat.messages.create>[1]) =>
      invokeOperator('companion.chat.messages.create', { sessionId, ...input }),
    list: (sessionId: string) => invokeOperator('companion.chat.messages.list', { sessionId }),
    // Message-text search across every chat, answered by the daemon in one request.
    search: (input: CompanionMessageSearchInput, signal?: AbortSignal) =>
      invokeOperator<'companion.chat.messages.search', CompanionMessageSearchResult>('companion.chat.messages.search', input, signal),
    steer: (sessionId: string, input: Parameters<typeof scopedPlatform.chat.messages.steer>[1]) =>
      invokeOperator('companion.chat.messages.steer', { sessionId, ...input }),
    // regenerate (companion.chat.messages.retry): re-run an assistant response
    // honestly. Omit messageId to regenerate the latest assistant reply. The prior
    // response is superseded (retained, flagged), never deleted, and a fresh turn
    // streams back over the same SSE channel.
    retry: (sessionId: string, input?: { messageId?: string }): Promise<CompanionRegenerateResult> =>
      invokeOperator('companion.chat.messages.retry', {
        sessionId,
        ...(input?.messageId ? { messageId: input.messageId } : {}),
      }),
    // edit-and-branch (companion.chat.messages.edit): edit a user message and branch
    // the conversation from it. The original (and everything after) is superseded
    // (retained, flagged); a new user message carrying `revisionOf` is appended and a
    // fresh turn answers it. The daemon route reads the edited text from `content`.
    edit: (sessionId: string, messageId: string, input: CompanionEditInput): Promise<CompanionEditResult> =>
      invokeOperator('companion.chat.messages.edit', {
        sessionId,
        messageId,
        content: input.content,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      }),
  },
  // Server-side turn stop (companion.chat.turns.cancel, platform 1.4+). The
  // terminal turn.cancelled event on the session stream is the authoritative
  // signal; treat 404 NO_ACTIVE_TURN as benign and feature-detect older
  // daemons with isMethodUnavailableError.
  turns: {
    cancel: (sessionId: string, input?: Parameters<typeof scopedPlatform.chat.turns.cancel>[1]) =>
      invokeOperator('companion.chat.turns.cancel', { sessionId, ...input }),
  },
  // A message sent while a reply is still being written waits for its turn; until
  // it starts, the owner can read, change or drop it (companion.chat.queuedMessages.*).
  queuedMessages: {
    list: (sessionId: string) => invokeOperator('companion.chat.queuedMessages.list', { sessionId }),
    edit: (sessionId: string, messageId: string, text: string) =>
      invokeOperator('companion.chat.queuedMessages.edit', { sessionId, messageId, text }),
    delete: (sessionId: string, messageId: string) =>
      invokeOperator('companion.chat.queuedMessages.delete', { sessionId, messageId }),
  },
  // Another version of an edited message or a regenerated reply, put on the conversation
  // (companion.chat.branches.switch). Called by its route until the regenerated contract names it.
  branches: {
    switch: (sessionId: string, messageId: string): Promise<CompanionBranchSwitched> =>
      requestJson<CompanionBranchSwitched>(
        `/api/companion/chat/sessions/${encodeURIComponent(sessionId)}/branches/switch`,
        { method: 'POST', body: { messageId }, explicitUserRequest: true },
      ),
  },
  // A file attached to a sent message, removed for good (companion.chat.attachments.remove):
  // the daemon deletes it from its store, keeps "<name> was removed" in the message and
  // stops giving it to the model. Called by its route until the regenerated contract names it.
  attachments: {
    remove: (sessionId: string, messageId: string, artifactId: string): Promise<CompanionAttachmentRemoved> =>
      requestJson<CompanionAttachmentRemoved>(
        `/api/companion/chat/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(artifactId)}`,
        { method: 'DELETE', explicitUserRequest: true },
      ),
  },
  events: scopedPlatform.chat.events,
};
