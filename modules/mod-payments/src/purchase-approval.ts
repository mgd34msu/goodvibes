import { unrefTimer, type AutonomyLevel } from '@goodvibes/contracts';
import { isStorageError, NEXT_TRY_MS, regularJob, StoreWhenPossible } from '@goodvibes/sandbox';
import {
  isAllowedApprovalTransport,
  isWithoutRate,
  NOT_CONFIRMED_IN_TIME,
  ORDERED_ELSEWHERE,
  WAITS_FOR_CONFIRMATION_MS,
  type PaymentEntryTransport,
  type PurchaseWindowManager,
  type PurchaseWindowRecord,
} from './checkout-flow.ts';
import { formatMinorUnits } from './money.ts';
import { sayWhoGetsCard } from './payment-services.ts';

/**
 * The one question every purchase of the agent begins with. Low, Medium and High buy only what the user confirms. Max
 * and YOLO buy by themselves when no answer comes in time, within the card's limit and the user's rule for the shop.
 *
 * The wait belongs to the purchase and not to the reply it was asked in: it goes on when a change of the level ends the
 * reply, and after a restart it is asked again. Either way the agent goes on once it is decided.
 */

/** What the module gets from the service it runs in, to ask the user and to let the agent go on. */
export interface PurchaseHost {
  readonly levelOf: (sessionId: string) => AutonomyLevel;
  /** How long Max and YOLO wait for an answer. */
  readonly waitMs: () => number;
  /** A time as the user reads it. */
  readonly timeOf: (at: number) => string;
  /**
   * Ask wherever the user gets approval cards. `stopped` when the user stopped the reply that waits, `replyEnded` when
   * it ended some other way, such as with a new level, and nothing when the service ends first.
   */
  readonly ask: (question: PurchaseQuestion) => Promise<'confirmed' | 'declined' | 'stopped' | 'replyEnded' | undefined>;
  /** Take the open question back: the purchase was decided some other way, or it is asked with another text. */
  readonly closeQuestion: (windowId: string, isApproved: boolean) => void;
  /** Calls the listener when the level of a session, or of all of them, changes. */
  readonly onLevelChange: (listener: (sessionId?: string) => void) => () => void;
  /** Let the agent go on in the session with this as its next message, of which the user reads the `line`. */
  readonly goOn: (sessionId: string, text: string, line: string) => void;
  /** The chat the user writes in, for a session that works on behalf of another. */
  readonly chatOf: (sessionId: string) => string;
  /** The bank wants something of the user. They are told in the chat, on their devices and in the channel they are asked in. */
  readonly tellOfBank: (check: BankAsks) => void;
  /**
   * Tell the user something about a purchase in the chat service they are asked in. With `isAnswer` it is about what they
   * wrote there; otherwise it is left out where the agent itself answers them.
   */
  readonly tellByChannel: (win: Pick<PurchaseWindowRecord, 'id' | 'sessionId'>, text: string, isAnswer: boolean) => void;
  /**
   * The service ended after these orders were sent and before the shop answered. Call it while the service starts, so
   * that the agent has it as the result of its call when it goes on. The user is told once the service has started.
   */
  readonly tellCutOffOrders: (orders: readonly CutOffOrder[]) => void;
  /** A purchase was opened or changed: the screens that show the purchases read them again. */
  readonly changed: () => void;
  /** Resolves when the service has started up. */
  readonly started: () => Promise<void>;
  /** Whether what this session was at before a restart goes on here, once that is known. Another machine may have taken it over. */
  readonly goesOnHere: (sessionId: string) => Promise<boolean>;
  /** The machine that can't be reached and may have gone on with the same purchase, by its name. */
  readonly mayBeOrderedOn: (win: Pick<PurchaseWindowRecord, 'sessionId' | 'createdAt'>) => string | undefined;
  /** The service is being ended. */
  readonly isEnding: () => boolean;
}

export interface BankAsks {
  readonly sessionId: string;
  readonly windowId: string;
  /** The total and the shop. */
  readonly payment: string;
  /** The address of the bank's page, when it was found. */
  readonly bank?: string | undefined;
  /** No other bank waits, so a code that says nothing more is for this one. */
  readonly isOnlyOne: boolean;
}

export interface CutOffOrder {
  readonly sessionId: string;
  readonly windowId: string;
  readonly forAgent: string;
  readonly forUser: string;
  /** Call together with what tells the user: until then the next start tells of the order again. */
  readonly noteTold: () => void;
}

export interface PurchaseQuestion {
  readonly sessionId: string;
  readonly windowId: string;
  readonly text: string;
  /** A reply of the agent waits for the answer. */
  readonly inReply: boolean;
  /** Nothing else waits for a word of the user, so a message that says only "confirm" is about this. */
  readonly isOnlyOne: boolean;
}

/** What a purchase may cost without the user's confirmation. */
export interface PurchaseLimits {
  /** The user's rule for this shop with this card. */
  readonly shopRule: (merchantDomain: string, profileId: string) => { readonly merchantPattern: string; readonly maxAmountUsd: number } | null;
  readonly checkCard: (win: PurchaseWindowRecord) => { readonly allowed: boolean; readonly reason: string };
  readonly cardOf: (profileId: string) => { readonly last4: string } | null;
  /** As the beginning of a sentence, such as "There is no exchange rate for TWD". */
  readonly whyNoRate: (currency: string) => string;
}

const NO_ANSWER = 'No answer came in time, so the agent buys it by itself.';
const WENT_ON_ELSEWHERE = 'The assistant went on on another computer.';

/** A timer that fires this late was held up by the machine's sleep, when nobody could answer. */
const SLEPT_MS = 60_000;

interface Waiting {
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** The question as it is shown now; a new object each time it is asked. */
  asked?: { readonly text: string } | undefined;
  /** The agent's calls that wait for it. They get nothing when the question is taken back. */
  readonly calls: Set<(win: PurchaseWindowRecord | undefined) => void>;
}

export const buysWithoutAnswer = (level: AutonomyLevel): boolean => level === 'max' || level === 'yolo';

export class PurchaseWaits {
  private readonly waiting = new Map<string, Waiting>();
  private readonly stopListening: () => void;
  private isDisposed = false;
  /** What was decided, and what follows from it. */
  private readonly decisions = new StoreWhenPossible('Storing what was decided about a purchase', () => this.isDisposed);

  constructor(
    private readonly windows: PurchaseWindowManager,
    private readonly limits: PurchaseLimits,
    private readonly host: PurchaseHost,
  ) {
    this.stopListening = host.onLevelChange((sessionId) => {
      for (const windowId of [...this.waiting.keys()]) {
        const win = this.windows.getWindow(windowId);
        if (win && (sessionId === undefined || win.sessionId === sessionId)) this.refresh(win);
      }
    });
  }

  /** Asks the user about a purchase of the agent and waits until it is decided. */
  async decide(win: PurchaseWindowRecord, signal: AbortSignal | undefined): Promise<PurchaseWindowRecord> {
    const decided = await new Promise<PurchaseWindowRecord | undefined>((resolve, reject) => {
      const known = this.waiting.get(win.id);
      const waiting: Waiting = known ?? { calls: new Set() };
      waiting.calls.add(resolve);
      signal?.addEventListener('abort', () => {
        if (waiting.calls.delete(resolve)) reject(new Error('The reply ended before the purchase was decided.'));
      }, { once: true });
      // The question belongs to the reply that waits for it now.
      if (known) this.ask(win, waiting);
      else this.beginNew(win, waiting);
    });
    if (!decided) throw new Error('Not bought. The question about it was taken back.');
    if (decided.state !== 'approved') throw new Error(`Not bought. ${decided.resolutionNote ?? 'It was cancelled.'}`);
    const resolutionNote = this.noteFor(decided);
    return resolutionNote ? { ...decided, resolutionNote } : decided;
  }

  /** What the agent is told with a purchase it may make now. */
  private noteFor(win: PurchaseWindowRecord): string {
    const other = this.host.mayBeOrderedOn(win);
    return [
      win.resolutionNote,
      other && `${other} can't be reached and may have ordered this too. Look at the orders at the shop first. When it is there, don't order it again, but cancel this purchase.`,
    ].filter(Boolean).join(' ');
  }

  /** A purchase that waits already and is the same one, so it is not asked about and bought twice. */
  findSame(purchase: Pick<PurchaseWindowRecord, 'sessionId' | 'merchantDomain' | 'profileId' | 'totalMinor' | 'currency' | 'summary'>): PurchaseWindowRecord | undefined {
    return this.windows.listAgentWaits().find((win) =>
      win.sessionId === purchase.sessionId
      && win.merchantDomain === purchase.merchantDomain
      && win.profileId === purchase.profileId
      && win.totalMinor === purchase.totalMinor
      && win.currency === purchase.currency
      // One that no call waits for is from an earlier reply, and the agent may put it in other words now.
      && (win.summary === purchase.summary || !this.waiting.get(win.id)?.calls.size));
  }

  /** Asks again about what waited when the service stopped, for the full time: until now nobody could answer. */
  async resume(): Promise<void> {
    if (this.windows.listAgentWaits().length === 0) return;
    await this.host.started();
    await Promise.all(this.windows.listAgentWaits().map(async ({ id, sessionId }) => {
      const isHere = await this.host.goesOnHere(sessionId);
      this.decisions.keep(() => {
        const win = this.windows.getWindow(id);
        if (win?.state !== 'pending_approval' || this.waiting.has(id)) return;
        if (isHere) this.beginNew(win, { calls: new Set() });
        else this.windows.cancelWindow(id, WENT_ON_ELSEWHERE);
      });
    }));
  }

  /** Another machine asks about this purchase now, as this one couldn't be reached. An order that is sent goes to its end here. */
  goesOnElsewhere(windowId: string): void {
    this.forget(windowId);
    if (this.windows.isUnsent(windowId)) this.windows.cancelWindow(windowId, WENT_ON_ELSEWHERE);
  }

  /** When a purchase that waits is bought without an answer, as things are now. */
  buysAt(win: PurchaseWindowRecord): number | undefined {
    if (win.state !== 'pending_approval' || !buysWithoutAnswer(this.host.levelOf(win.sessionId)) || this.exceededRule(win)) return undefined;
    return win.buysAt;
  }

  /** The user changed their limits for shops. Returns the purchases that wait and are asked about another way now. */
  limitsChanged(): readonly PurchaseWindowRecord[] {
    const changed = [...this.waiting].flatMap(([windowId, waiting]) => {
      const { asked } = waiting;
      const win = this.windows.getWindow(windowId);
      if (win) this.refresh(win, waiting);
      const now = waiting.asked === asked ? undefined : this.windows.getWindow(windowId);
      return now ? [now] : [];
    });
    if (changed.length > 0) this.host.changed();
    return changed;
  }

  /** A limit or a card came from another machine of the group, or was removed there, or the exchange rates came. */
  limitsCame(): void {
    this.decisions.keep(() => { this.limitsChanged(); });
  }

  /** The user answered without confirming or declining, so it is not bought until they do. */
  leaveUnclear(windowId: string): void {
    const win = this.windows.getWindow(windowId);
    if (win?.state !== 'pending_approval' || !this.waiting.has(windowId)) return;
    const more = buysWithoutAnswer(this.host.levelOf(win.sessionId)) ? Date.now() + WAITS_FOR_CONFIRMATION_MS : 0;
    this.refresh(this.windows.setWait(windowId, { expiresAt: Math.max(win.expiresAt, more) }));
  }

  /** The agent reads what the user writes in the chat only after the wait, so it is taken for the answer here. */
  userWrote(sessionId: string, text: string, transport: PaymentEntryTransport): void {
    const here = [...this.waiting.keys()].filter((windowId) => this.windows.getWindow(windowId)?.sessionId === sessionId);
    const [windowId, ...others] = here;
    if (windowId && others.length === 0 && isAllowedApprovalTransport(transport)) {
      this.windows.offerOwnerReply({ replyText: text, transport, windowId }).catch(() => { /* it holds a card number, and the purchase still waits */ });
    } else {
      for (const id of here) this.leaveUnclear(id);
    }
  }

  /** Takes the question back. */
  forget(windowId: string): void {
    const waiting = this.waiting.get(windowId);
    if (!waiting) return;
    this.waiting.delete(windowId);
    clearTimeout(waiting.timer);
    if (waiting.asked) this.decisions.keep(() => this.host.closeQuestion(windowId, false));
    for (const settle of waiting.calls) settle(undefined);
  }

  /** The purchase was decided, here or anywhere else. */
  settle(win: PurchaseWindowRecord): void {
    const waiting = this.waiting.get(win.id);
    if (!waiting) return;
    this.waiting.delete(win.id);
    clearTimeout(waiting.timer);
    if (waiting.asked) this.decisions.keep(() => this.host.closeQuestion(win.id, win.state === 'approved'));
    for (const settle of waiting.calls) settle(win);
    if (waiting.calls.size > 0) return;
    // Not within the change that settled it, which may still be writing.
    queueMicrotask(() => this.decisions.keep(() => this.host.goOn(win.sessionId, this.howToGoOn(win), this.lineFor(win))));
  }

  dispose(): void {
    this.stopListening();
    for (const windowId of [...this.waiting.keys()]) this.forget(windowId);
    this.isDisposed = true;
  }

  /** When that can't be stored, the purchase doesn't wait here. */
  private beginNew(win: PurchaseWindowRecord, waiting: Waiting): void {
    this.waiting.set(win.id, waiting);
    try {
      this.begin(win, waiting);
    } catch (err) {
      clearTimeout(waiting.timer);
      this.waiting.delete(win.id);
      throw err;
    }
  }

  private begin(win: PurchaseWindowRecord, waiting: Waiting): void {
    const now = Date.now();
    const current = this.windows.setWait(win.id, {
      // Once an answer was unclear, only a confirmation counts, also after a restart.
      ...(win.buysAt !== undefined ? { buysAt: now + this.host.waitMs() } : {}),
      expiresAt: now + WAITS_FOR_CONFIRMATION_MS,
    });
    this.refresh(current, waiting);
  }

  /** Brings the question and the timer in line with the level and the times. */
  private refresh(win: PurchaseWindowRecord, waiting = this.waiting.get(win.id)): void {
    if (!waiting) return;
    if (this.host.levelOf(win.sessionId) === 'off') {
      this.windows.cancelWindow(win.id, 'Autonomy is Off, so the agent buys nothing.');
      return;
    }
    const buysAt = this.buysAt(win);
    // An answer is taken until it is bought.
    const current = buysAt !== undefined && buysAt + SLEPT_MS > win.expiresAt
      ? this.windows.setWait(win.id, { buysAt, expiresAt: buysAt + SLEPT_MS })
      : win;
    this.setTimer(current, waiting);
    if (waiting.asked?.text !== this.question(current)) this.ask(current, waiting);
  }

  private setTimer(win: PurchaseWindowRecord, waiting: Waiting): void {
    clearTimeout(waiting.timer);
    const due = Math.min(win.buysAt ?? Number.POSITIVE_INFINITY, win.expiresAt);
    this.decideIn(Math.max(0, due - Date.now()), win.id, waiting, due);
  }

  private decideIn(ms: number, windowId: string, waiting: Waiting, due: number): void {
    clearTimeout(waiting.timer);
    waiting.timer = setTimeout(() => {
      // An answer that came in time counts, also when it couldn't be stored before the time was up.
      if (!this.decisions.storeAll() || !this.decideUnanswered(windowId, waiting, due)) this.decideIn(NEXT_TRY_MS, windowId, waiting, due);
    }, ms);
    unrefTimer(waiting.timer);
  }

  private readonly decideUnanswered = regularJob('Deciding about a purchase without your answer', (windowId: string, waiting: Waiting, due: number) =>
    this.timeIsUp(windowId, waiting, due));

  private timeIsUp(windowId: string, waiting: Waiting, due: number): void {
    const win = this.windows.getWindow(windowId);
    if (this.waiting.get(windowId) !== waiting || win?.state !== 'pending_approval') return;
    if (Date.now() > due + SLEPT_MS) {
      this.begin(win, waiting);
    } else if (win.buysAt !== undefined && win.buysAt <= due) {
      if (this.buysAt(win) === undefined) {
        // The level that holds now decides. When it goes up later, the purchase still needs the confirmation.
        this.refresh(this.windows.setWait(windowId, { expiresAt: win.expiresAt }), waiting);
        return;
      }
      const card = this.limits.checkCard(win);
      if (card.allowed) this.windows.claimTransition(windowId, ['pending_approval'], 'approved', NO_ANSWER);
      else this.windows.cancelWindow(windowId, `${card.reason}.`);
    } else if (win.expiresAt <= due) {
      this.windows.claimTransition(windowId, ['pending_approval'], 'expired', NOT_CONFIRMED_IN_TIME);
    } else {
      this.setTimer(win, waiting);
    }
  }

  /** `isRepeated` when it is the same question once more, because the reply it stood in ended. */
  private ask(win: PurchaseWindowRecord, waiting: Waiting, isRepeated = false): void {
    if (waiting.asked) this.host.closeQuestion(win.id, false);
    const asked = { text: this.question(win) };
    waiting.asked = asked;
    void this.host.ask({
      sessionId: win.sessionId,
      windowId: win.id,
      text: asked.text,
      inReply: !isRepeated && waiting.calls.size > 0,
      isOnlyOne: this.windows.listWaitingForDecision().length <= 1,
    }).then((answer) => {
      if (waiting.asked !== asked || this.waiting.get(win.id) !== waiting || answer === undefined) return;
      waiting.asked = undefined;
      this.decisions.keep(() => {
        if (answer === 'stopped') {
          // The user stopped the reply, so nobody goes on with it.
          this.forget(win.id);
          this.windows.cancelWindow(win.id, 'The user stopped it.');
        } else if (this.waiting.get(win.id) !== waiting) {
          return;
        } else if (answer === 'confirmed') {
          this.windows.confirmWindow(win.id);
        } else if (answer === 'declined') {
          this.windows.denyWindow(win.id);
        } else {
          const current = this.windows.getWindow(win.id);
          if (current) this.ask(current, waiting, true);
        }
      });
    }, (err: unknown) => {
      if (waiting.asked !== asked || this.waiting.get(win.id) !== waiting) return;
      // The user may not have been asked everywhere, so the time to answer begins once they can be.
      waiting.asked = undefined;
      this.decisions.keep(() => this.host.closeQuestion(win.id, false));
      this.decideIn(NEXT_TRY_MS, win.id, waiting, 0);
      if (!isStorageError(err)) throw err;
    });
  }

  private exceededRule(win: PurchaseWindowRecord): ReturnType<PurchaseLimits['shopRule']> {
    const rule = this.limits.shopRule(win.merchantDomain, win.profileId);
    return rule && win.amountUsd > rule.maxAmountUsd + 1e-9 ? rule : null;
  }

  private question(win: PurchaseWindowRecord): string {
    const card = this.limits.cardOf(win.profileId);
    const dollars = win.currency === 'USD' || isWithoutRate(win) ? '' : ` (about $${win.amountUsd.toFixed(2)})`;
    const total = `${formatMinorUnits(win.totalMinor, win.currency)}${dollars}`;
    const receiver = win.cardGoesTo === undefined ? '' : ` ${sayWhoGetsCard(win.cardGoesTo, win.merchantDomain)}`;
    const other = this.host.mayBeOrderedOn(win);
    const twice = other === undefined ? '' : ` ${other} can't be reached and may have ordered this already.`;
    const what = `Buy at ${win.merchantName} (${win.merchantDomain}): ${win.summary.replace(/[.\s]+$/, '')}. Total ${total}${card ? `, card •••• ${card.last4}` : ''}.${receiver}${twice}`;
    const buysAt = this.buysAt(win);
    if (buysAt !== undefined) return `${what} If you don't answer by ${this.host.timeOf(buysAt)}, the agent buys it by itself.`;
    const rule = buysWithoutAnswer(this.host.levelOf(win.sessionId)) ? this.exceededRule(win) : null;
    const until = `It is only bought if you confirm it by ${this.host.timeOf(win.expiresAt)}.`;
    if (isWithoutRate(win)) return `${what} ${this.limits.whyNoRate(win.currency)}, so your limits don't count this purchase. ${until}`;
    return rule ? `${what} Your rule for ${rule.merchantPattern} goes up to $${rule.maxAmountUsd.toFixed(2)}. ${until}` : `${what} ${until}`;
  }

  private lineFor(win: PurchaseWindowRecord): string {
    const purchase = `The purchase at ${win.merchantName} for ${formatMinorUnits(win.totalMinor, win.currency)}`;
    if (win.resolutionNote === ORDERED_ELSEWHERE) return `${purchase} was made on another computer`;
    return win.state === 'approved' ? `${purchase} goes on` : `${purchase} is not made, and the agent goes on without it`;
  }

  private howToGoOn(win: PurchaseWindowRecord): string {
    const what = `the purchase at ${win.merchantName} for ${formatMinorUnits(win.totalMinor, win.currency)} (${win.summary}; windowId ${win.id})`;
    if (win.resolutionNote === ORDERED_ELSEWHERE) return `Not bought here: ${what}. ${ORDERED_ELSEWHERE} Don't open it again, and don't tell the user that it was not bought.`;
    return win.state === 'approved'
      ? `Go on with ${what}. ${this.noteFor(win)} Take it to the end now: if the shop's checkout is no longer open, open it again. Fill in the card with payments_window_fill_card and send the order with payments_window_submit_order, both with this windowId. Nothing more is asked.`
      : `Not bought: ${what}. ${win.resolutionNote ?? ''} Don't open it again. Go on without it and say that it was not bought.`;
  }
}
