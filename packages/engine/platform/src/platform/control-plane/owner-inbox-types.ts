import type { Refusal } from '@goodvibes/engine/errors';
import type { AskPresentation } from '../permissions/ask-presentation.js';
import type { PermissionPromptRequest } from '../permissions/prompt.js';
import type { ApprovalActions } from './approval-actions.js';
import type { ApprovalBroker } from './approval-broker.js';
import type { ApprovalReading, ApprovalViewer } from './approval-lifecycle.js';
import type { OwnerAskerKind } from './owner-asker-liveness.js';
import type { QuestionAskerScope, QuestionStore, StoredOwnerItemKind } from './question-store.js';

/**
 * `decision` is a call Jev decided for the owner at the permission gate: it is
 * open while the owner can still act on it (undo, never, always, ask, keep),
 * and only a list that names the kind shows it, so it never reads as something
 * waiting on the owner.
 *
 * `report` is the answer of a run nobody was watching (a scheduled run or a
 * trigger's turn) that named no surface to deliver to, or whose delivery
 * failed: it is open until the owner answers `read`.
 */
export type OwnerItemKind = 'approval' | 'question' | 'claim' | 'purchase' | 'queued-action' | 'decision' | 'report';
export type OwnerItemStatus = 'open' | 'answered' | 'withdrawn' | 'expired';

/** An answer: one of the item's options, or free text when it has none. Text may accompany an option. */
export interface OwnerAnswer {
  readonly option?: string | undefined;
  readonly text?: string | undefined;
  /**
   * For an approval: the `revision` of the approval the answer was given to
   * (the item's `revision`). Required for approvals; a stale one is refused
   * with the current reading. Never stored on a question's answer.
   */
  readonly expectedRevision?: number | undefined;
}

/** Who answered and from where. Taken from the authenticated request, never from the answer body. */
export interface OwnerAnswerSource {
  readonly actor: string;
  readonly surface: string;
  /**
   * The owner in person answered (their own credential, their sign-in or a device they paired, never a model acting for them):
   * every surface says "you"; any other answerer is named. Absent on answers from before it was kept.
   */
  readonly owner?: true | undefined;
}

/**
 * What became of an answer: `delivered` (the asker is open and takes it on its
 * next model request, or has taken it), `waiting` (kept on the question until
 * the asker is next opened), `undeliverable` (the asker was deleted or can
 * never be opened again; `reason` says which). The answer stays on the item in
 * every state.
 */
export type OwnerAnswerDeliveryState = 'delivered' | 'waiting' | 'undeliverable';

export interface OwnerAnswerDelivery {
  readonly state: OwnerAnswerDeliveryState;
  /** Who the answer went to, or is meant for ("agent …", "session …"). */
  readonly to: string;
  /** For `waiting` and `undeliverable`: what happens next, or why it cannot arrive. */
  readonly reason?: string | undefined;
}

export interface OwnerItem {
  readonly id: string;
  readonly kind: OwnerItemKind;
  readonly status: OwnerItemStatus;
  readonly sessionId?: string | undefined;
  readonly title: string;
  readonly detail: string;
  /** Empty: answer with free text. */
  readonly options: readonly string[];
  readonly askedBy?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt?: number | undefined;
  readonly answer?: OwnerAnswer | undefined;
  readonly answeredBy?: OwnerAnswerSource | undefined;
  /** When it stopped being open: answered, withdrawn or (for approvals) cancelled or expired. */
  readonly closedAt?: number | undefined;
  /** Why a withdrawn item was taken back. */
  readonly withdrawnReason?: string | undefined;
  readonly key?: string | undefined;
  readonly metadata?: Readonly<Record<string, string | number | boolean>> | undefined;
  /** For an answered question with an asker: whether the answer reached it, waits for it, or cannot reach it. */
  readonly delivery?: OwnerAnswerDelivery | undefined;
  /** For an approval: the record's revision (send it as `expectedRevision` when answering). */
  readonly revision?: number | undefined;
  /** For an approval: its reading for the viewer that listed it (approval-lifecycle.ts). */
  readonly reading?: ApprovalReading | undefined;
  /**
   * What the ask says (permissions/ask-presentation.ts): its question,
   * consequence, choices and why, the same words on every surface. Present
   * where the inbox was given the facts to word it (the daemon's).
   */
  readonly presentation?: AskPresentation | undefined;
}

/** Words an item: the ask's request for an approval item, the item alone otherwise. */
export type OwnerItemPresenter = (item: OwnerItem, request?: PermissionPromptRequest) => AskPresentation;

/** What a producer posts. Approvals are raised through the approval broker, not posted. */
export interface NewOwnerItem {
  readonly kind: StoredOwnerItemKind;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly options?: readonly string[] | undefined;
  readonly sessionId?: string | undefined;
  readonly askedBy?: string | undefined;
  /** The producer's own name for the item (a purchase window id, a sender). A second post under an open key returns the first item. */
  readonly key?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly metadata?: Readonly<Record<string, string | number | boolean>> | undefined;
}

export interface OwnerInboxListFilter {
  /** `open` (default), `closed` (answered, withdrawn, expired) or `all`. */
  readonly status?: 'open' | 'closed' | 'all' | undefined;
  readonly kinds?: readonly OwnerItemKind[] | undefined;
  readonly sessionId?: string | undefined;
  readonly limit?: number | undefined;
  /** A `nextCursor` an earlier page returned: this page starts after that item. */
  readonly cursor?: string | undefined;
  /** Who is reading, for an approval's reading; the owner when absent. */
  readonly viewer?: ApprovalViewer | undefined;
}

/** One page of the inbox and, while more follow, the cursor of the next. */
export interface OwnerInboxPage {
  readonly items: readonly OwnerItem[];
  readonly nextCursor?: string | undefined;
}

/** Who asked a question and where the facts about it are kept, read from the item. */
export interface OwnerAsker {
  /** The session the answer goes back to. */
  readonly session?: string | undefined;
  /** The agent that asked, when one did; it takes the answer while it runs. */
  readonly agent?: string | undefined;
  readonly host?: 'hosted' | 'daemon' | undefined;
  readonly sessionFile?: string | undefined;
}

/**
 * Whether the asker is open right now (`attached`), can be opened again but is
 * not open (`closed`, with what reopens it), or can never be opened again
 * (`gone`, with why).
 */
export type OwnerAskerPresence =
  | { readonly state: 'attached' | 'closed'; readonly title?: string | undefined; readonly reopens?: string | undefined }
  | { readonly state: 'gone'; readonly reason: string };

/** Says where an asker is. */
export type OwnerAskerPresenceProbe = (asker: OwnerAsker, running: boolean) => OwnerAskerPresence | undefined;

/** What the asking side reports about an answer it took (`delivered`) or can never take (`undeliverable`). */
export interface OwnerAnswerDeliveryReport {
  readonly state: 'delivered' | 'undeliverable';
  readonly reason?: string | undefined;
}

/**
 * Where a process reads the answers its askers wait for: the one store, read
 * directly. Every call is synchronous, so a conversation can look just before
 * it builds a model request.
 */
export interface OwnerAnswerReader {
  /** Moves when anything in the store changed, in any process. */
  revision(): number;
  get(id: string): OwnerItem | undefined;
  /** One asker's open questions and the answers it has not had delivered (one indexed read). */
  pendingFor(scope: QuestionAskerScope): readonly OwnerItem[];
  /**
   * The caller is putting the answer on a model request: it is marked taken by
   * this process. True for the first taker, for this process taking it again,
   * and for a take after the taker that held it died; false otherwise.
   */
  take(id: string): boolean;
  /** The request carrying these answers was accepted: they are delivered. One statement. */
  confirmDelivered(ids: readonly string[]): void;
  /** The lock file a running asker holds while it waits on a question (owner-asker-liveness.ts). */
  askerLivenessPath(kind: OwnerAskerKind, id: string): string;
}

export type OwnerAnswerOutcome =
  | { readonly applied: true; readonly item: OwnerItem; readonly delivery?: OwnerAnswerDelivery | undefined }
  | { readonly applied: false; readonly item?: OwnerItem | undefined; readonly refusal: Refusal };

export type OwnerPostOutcome =
  | { readonly created: boolean; readonly item: OwnerItem };

export type OwnerInboxListener = (item: OwnerItem) => void;

/** The part of the approval broker the inbox reads and answers through (through the approvals port, approval-actions.ts). */
export type OwnerInboxApprovalSource = Pick<ApprovalBroker, 'homeNode' | 'listApprovals' | 'getApproval' | 'claimApproval' | 'resolveApproval' | 'cancelApproval' | 'releaseApproval' | 'subscribe'>
  & { readonly eventPublisher?: Pick<NonNullable<ApprovalBroker['eventPublisher']>, 'publishEvent'> | null | undefined };

/** A list that can say it is incomplete: `unreachable` is why the daemon's part is missing, when it is. */
export interface OwnerInboxListReport {
  readonly items: readonly OwnerItem[];
  readonly unreachable?: string | undefined;
  /** The daemon that did not answer, as an address a person reads (`https://10.0.0.7:3421`), when `unreachable` is set. */
  readonly daemon?: string | undefined;
}

export interface OwnerInboxPort {
  list(filter?: OwnerInboxListFilter): Promise<readonly OwnerItem[]>;
  /**
   * The list, saying when it holds only this machine's items because the
   * daemon did not answer. Absent on a port whose list is always whole.
   */
  listReport?(filter?: OwnerInboxListFilter): Promise<OwnerInboxListReport>;
  /** One item by id, open or closed. */
  find(id: string, viewer?: ApprovalViewer): Promise<OwnerItem | undefined>;
  answer(id: string, answer: OwnerAnswer): Promise<OwnerAnswerOutcome>;
}

/**
 * Applies the owner's choice on a `decision` item in the process whose gate
 * made the decision; resolves with what was done, in words, or throws to say
 * why it could not be done (the item then stays open).
 */
export type OwnerDecisionHandler = (item: OwnerItem, option: string, signal?: AbortSignal) => Promise<string>;

/**
 * Carries out the owner's answer on an item (a claim) before the answer is
 * recorded: resolves once the effect is saved, or throws to say why it could
 * not be (the item then stays open and the answer is refused with that reason).
 */
export type OwnerAnswerEffect = (item: OwnerItem, answer: OwnerAnswer) => Promise<void>;

export interface OwnerInboxOptions {
  readonly questions: QuestionStore;
  /** The approval broker of the same composition. Absent: the inbox holds only its own items. */
  readonly approvals?: OwnerInboxApprovalSource | undefined;
  /** The approvals port to read and answer through; the local one over `approvals` when absent. */
  readonly approvalActions?: ApprovalActions | undefined;
  /** Where askers are read from; the first probe that knows an asker answers. See {@link OwnerInbox.usePresence}. */
  readonly presence?: readonly OwnerAskerPresenceProbe[] | undefined;
  readonly now?: (() => number) | undefined;
}
