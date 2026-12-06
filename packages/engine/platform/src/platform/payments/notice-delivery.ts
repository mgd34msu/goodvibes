import { decisionOrClassic } from '../runtime/decision-policy.js';
/**
 * notice-delivery.ts, actually sending the notice, and reporting what happened.
 *
 * ══ The gap this closes ═══════════════════════════════════════════════════
 *
 * `message.ts` RENDERS a notice and returns a string. `windows.ts` CONSUMES a
 * delivery report, `{ channel, delivered }` per channel, and decides from it.
 * Between those two sits a send that nothing was performing: the capability
 * would render a notice into nothing, then evaluate a window against a report
 * nobody produced, and a purchase would proceed on a "silence" that was really
 * a message never sent.
 *
 * That is the difference between a policy engine and a capability, and it is
 * this module.
 *
 * ══ Delivered means the router said so ════════════════════════════════════
 *
 * `delivered` is set from the router's actual outcome per channel, never
 * assumed. A strategy that throws, a missing chat id, an expired token, a
 * surface with no binding, produces `delivered: false` for that channel and
 * the window then applies the owner's undeliverable ruling, which is opposite
 * on the two window kinds and is the entire reason this flag has to be true.
 *
 * The failure is recorded per channel rather than collapsed into one boolean,
 * because "Telegram worked and Slack did not" and "nothing worked" are
 * different facts and the second one is the one that changes an outcome.
 *
 * ══ secretsManager is required upstream ═══════════════════════════════════
 *
 * This module takes an already-constructed router. `ChannelDeliveryRouter`
 * throws without `secretsManager` when it builds the default strategies, and
 * that constructor check is load-bearing: every surface whose credential is a
 * `goodvibes://secrets/...` reference fails SILENTLY without it, which is the
 * exact shape of a purchase notice that never arrives while the window records
 * a clean silence. Nothing here weakens or works around that requirement.
 *
 * ══ Escaping ══════════════════════════════════════════════════════════════
 *
 * Every merchant-derived string in a notice has already been through
 * `sanitizeNoticeField`, whose trigger set removes backtick, asterisk,
 * underscore, tilde, pipe, angle brackets, ampersand, SQUARE BRACKETS and
 * PARENTHESES. The last two are what a Discord masked link `[text](url)` is
 * built from, and Discord renders those in bot and webhook messages, so they
 * are stripped at the point the field enters the notice rather than per
 * channel. A per-channel escaper applied afterwards would be a second place for
 * the rule to live and drift; the assertion instead is that nothing
 * markup-shaped survives into the rendered notice at all.
 */
import { judgmentPort } from '@goodvibes/engine/errors';
import { sanitizeNoticeField } from '../security/notice-text.js';
import { approvalReply, vetoReply } from './batteries/payment-reply.js';
import type { ChannelDelivery } from './windows.js';
import type { PaymentNotifier } from './checkout-flow.js';
import type { CommandAuthorityChannel, PaymentAnswerChannel } from './types.js';
import type { ChannelDeliveryResult } from '../channels/delivery/types.js';
import { capturePaymentNoticeReceipt } from './notice-receipt.js';

/**
 * One place a payment notice can be sent, already resolved to a routable target.
 *
 * `backfillable` is recorded with each delivery. Whether a restart can read a
 * channel's replies back is decided by the channel itself
 * (`RESTART_READABLE_CHANNELS` in windows.ts), never by this flag.
 */
export interface PaymentNoticeTarget {
  readonly channel: CommandAuthorityChannel;
  /** Whatever the router needs to address this surface. Opaque here. */
  readonly request: unknown;
  readonly backfillable: boolean;
}

/** The narrow slice of `ChannelDeliveryRouter` this needs. */
export interface PaymentNoticeRouter {
  deliver(request: never): Promise<string | undefined>;
  deliverWithReceipt?(request: never): Promise<ChannelDeliveryResult>;
}

/**
 * Where an answer comes back from.
 *
 * Separated from delivery because they are genuinely different directions and
 * different infrastructure: a send is a router call, an answer is an inbound
 * message arriving on a channel minutes later. A port keeps the window logic
 * testable without standing up an inbound pipeline.
 */
export interface PaymentReplySource {
  /** Reserve reception before a send. Arming supplies only the channels whose
   * delivery actually succeeded and happens after the window journal flush. */
  prepareAnswer?(input: Omit<Parameters<PaymentReplySource['waitForAnswer']>[0], 'deadlineMs'>): PreparedPaymentReply;
  /**
   * Resolve with the first answer that arrives before the deadline, or null.
   *
   * Null must mean SILENCE and nothing else. An implementation that resolved
   * null on its own internal error would convert a failure into "the owner did not
   * object", which on the veto path buys something.
   * Cancellation, a failed reply reading, and a reading still unresolved at
   * the deadline therefore reject instead of returning null.
   *
   * `notice` is the message the owner was sent; a reply is read against it.
   */
  waitForAnswer(input: {
    readonly purchaseId: string;
    readonly kind: 'approval' | 'veto';
    readonly deadlineMs: number;
    readonly channels: readonly CommandAuthorityChannel[];
    readonly notice: string;
    readonly signal?: AbortSignal | undefined;
    readonly requireDeliveryReceipt?: boolean | undefined;
    readonly deliveries?: readonly ChannelDelivery[] | undefined;
  }): Promise<{
    readonly answer: 'approve' | 'deny' | 'acknowledge' | 'object' | 'hold' | 'not-understood';
    readonly channel: PaymentAnswerChannel;
  } | null>;
}

export interface PreparedPaymentReply {
  waitForAnswer(input: { readonly deadlineMs: number; readonly channels: readonly CommandAuthorityChannel[];
    readonly deliveries?: readonly ChannelDelivery[] | undefined }): ReturnType<PaymentReplySource['waitForAnswer']>;
  cancel(): void;
}

export interface ChannelPaymentNotifierDeps {
  /** Native channel replies must identify the actual delivered notice. */
  readonly requireDeliveryReceipt?: boolean | undefined;
  readonly router: PaymentNoticeRouter;
  readonly targets: readonly PaymentNoticeTarget[];
  readonly replies: PaymentReplySource;
  /** Called with the reason a channel failed, for the operator log. Never the notice. */
  readonly onDeliveryFailure?: ((input: {
    readonly channel: CommandAuthorityChannel;
    readonly reason: string;
  }) => void) | undefined;
}

/** The decision site the reply readings are logged under. */
export const PAYMENT_REPLY_SITE = 'payments.reply';

import type { PaymentAnswer } from './window-view.js';
export type { PaymentAnswer } from './window-view.js';

/**
 * What a reply to a purchase notice was read as. `not-understood` is a veto
 * window's answer only: the owner replied in time with something that was not
 * a go-ahead, so the purchase is held and asked about again explicitly.
 */
export type PaymentReplyReading = PaymentAnswer | 'hold' | 'not-understood';

/**
 * Read an inbound reply as an answer to the notice it follows, or as nothing.
 *
 * Read by Jev, once per window kind (`engine.payments.approval-reply`,
 * `engine.payments.veto-reply`), because the same words settle the two
 * windows differently: "go" is an approval on one and an acknowledgement on
 * the other. An answer is taken only when the reading acts.
 *
 * Short of that, the windows differ. On an approval window anything else is no
 * answer, and silence already means no. On a veto window, where silence spends,
 * one rule decides: a reply addressed to the notice (`addressed`, its receipt
 * matched) or whose best reading is an objection at any confidence, and that is
 * not a confident go-ahead, is `not-understood`; the window's timer stops and
 * the owner is asked for an explicit yes. Unaddressed chat that reads as
 * neither stays no answer.
 *
 * Without a decision model, code reads the reply as the notice's own words
 * (`codeReplyReading`): only the exact word the notice offers buys, any word
 * of refusal stops, and on a veto window anything else holds the purchase for
 * an explicit yes, because code cannot tell an objection from other chat.
 */
export async function readPaymentReply(
  reply: string,
  kind: 'approval' | 'veto',
  notice: string,
  signal?: AbortSignal,
  assertCurrent?: () => void,
  options: { readonly addressed?: boolean | undefined } = {},
): Promise<PaymentReplyReading | null> {
  const current = () => { signal?.throwIfAborted(); assertCurrent?.(); };
  current();
  if (reply.trim().length === 0) return null;
  return decisionOrClassic(() => readReplyWithModel(reply, kind, notice, current, signal, options),
    () => codeReplyReading(reply, kind));
}

/** The words a refusal is given in; each stops a purchase on either window. */
const REFUSAL_WORDS: ReadonlySet<string> = new Set(['deny', 'stop', 'no', 'cancel', 'decline', 'reject']);
/** Words that pause a veto countdown and ask for explicit approval instead. */
const HOLD_WORDS: ReadonlySet<string> = new Set(['hold', 'pause', 'wait']);

/**
 * A reply read by code alone: the exact go-ahead word the notice offers
 * ("approve" on an approval, "go" on a veto), a hold/pause word on a veto
 * ("hold", "pause", "wait"), or a refusal word. Anything else is no answer on
 * an approval window (silence there already means no) and `not-understood` on
 * a veto window (the purchase is held for an explicit yes), so no wording code
 * cannot read ever buys.
 */
function stripTrailingReplyPunctuation(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1]!;
    if (ch === '.' || ch === '!' || /\s/u.test(ch)) {
      end -= 1;
      continue;
    }
    break;
  }
  return end === value.length ? value : value.slice(0, end);
}

function codeReplyReading(reply: string, kind: 'approval' | 'veto'): PaymentReplyReading | null {
  const word = stripTrailingReplyPunctuation(reply.normalize('NFKC').trim().toLowerCase());
  if (word.length === 0) return null;
  if (REFUSAL_WORDS.has(word)) return kind === 'approval' ? 'deny' : 'object';
  if (kind === 'approval') return word === 'approve' ? 'approve' : null;
  if (HOLD_WORDS.has(word)) return 'hold';
  return word === 'go' ? 'acknowledge' : 'not-understood';
}

async function readReplyWithModel(reply: string, kind: 'approval' | 'veto', notice: string, current: () => void,
  signal: AbortSignal | undefined, options: { readonly addressed?: boolean | undefined }): Promise<PaymentReplyReading | null> {
  const port = judgmentPort(PAYMENT_REPLY_SITE);
  if (kind === 'approval') {
    const read = await approvalReply.read(port, notice, reply, { site: PAYMENT_REPLY_SITE, beforeAttempt: current, ...(signal === undefined ? {} : { signal }) });
    current();
    const answer = read.reading.outcome === 'act' && read.reading.choice !== 'unclear' ? read.reading.choice : null;
    read.recordAction(answer ?? 'no answer');
    return answer;
  }
  const read = await vetoReply.read(port, notice, reply, { site: PAYMENT_REPLY_SITE, beforeAttempt: current, ...(signal === undefined ? {} : { signal }) });
  current();
  const acting = read.reading.outcome === 'act' && read.reading.choice !== 'unclear' ? read.reading.choice : null;
  const answer: PaymentReplyReading | null = acting
    ?? (read.reading.choice === 'object' || options.addressed === true ? 'not-understood' : null);
  read.recordAction(answer ?? 'no answer');
  return answer;
}

/**
 * A notifier that really sends, over the same router that carries every other
 * channel message.
 *
 * One send per configured channel, all of them for the same notice, and the
 * report says per channel what happened. There is no retry: a purchase notice
 * that failed to send is information the window needs NOW, and a retry loop
 * would push the decision past the point where the total is still valid.
 */
export function createChannelPaymentNotifier(deps: ChannelPaymentNotifierDeps): PaymentNotifier {
  const prepareReply = deps.replies.prepareAnswer?.bind(deps.replies);
  const deliver = deps.router.deliver.bind(deps.router);
  const deliverWithReceipt = deps.router.deliverWithReceipt?.bind(deps.router);
  const notifier: PaymentNotifier = {
    async deliver(input): Promise<readonly ChannelDelivery[]> {
      const current = () => { input.signal?.throwIfAborted(); input.assertCurrent?.(); };
      current();
      const deliveries: ChannelDelivery[] = [];
      for (const target of deps.targets) {
        current();
        let delivered = false;
        let receipt: ChannelDelivery['receipt'];
        try {
          // The router's request shape belongs to the channels layer; this
          // module carries it through untouched rather than reconstructing it,
          // so a change there does not silently reshape a payment notice.
          const request = { ...(target.request as Record<string, unknown>), content: input.message, assertCurrent: input.assertCurrent, signal: input.signal };
          if (deliverWithReceipt) {
            const result = await deliverWithReceipt(request as never);
            current();
            const acknowledged = result.receipt;
            receipt = acknowledged === undefined ? undefined : capturePaymentNoticeReceipt(acknowledged, target.channel) ?? undefined;
          } else await deliver(request as never);
          current();
          delivered = true;
        } catch (error) {
          current();
          // The notice itself never enters the log line. It contains the
          // merchant, the item and the total, and an operator log is a wider
          // read path than the channel the notice was meant for.
          deps.onDeliveryFailure?.({
            channel: target.channel,
            reason: input.assertCurrent || input.signal ? 'The guarded purchase notice could not be delivered.' : sanitizeNoticeField(error instanceof Error ? error.message : 'unknown error', 200),
          });
        }
        deliveries.push({
          channel: target.channel,
          delivered,
          backfillable: target.backfillable,
          ...(receipt === undefined ? {} : { receipt }),
        });
      }
      current();
      return deliveries;
    },

    async awaitAnswer(input) {
      const channels = deps.targets.map((target) => target.channel);
      return deps.replies.waitForAnswer({
        purchaseId: input.purchaseId,
        kind: input.kind,
        deadlineMs: input.deadlineMs,
        channels,
        notice: input.notice,
        signal: input.signal,
        requireDeliveryReceipt: deps.requireDeliveryReceipt,
      });
    },
  };
  const deliverNotice = notifier.deliver.bind(notifier);
  if (prepareReply) notifier.prepareWindow = input => {
    const purchaseId = input.purchaseId, kind = input.kind, notice = input.notice;
    const signal = input.signal, assertCurrent = input.assertCurrent;
    signal?.throwIfAborted(); assertCurrent?.();
    const channels = Object.freeze(deps.targets.map(target => target.channel));
    const prepared = prepareReply({ purchaseId, kind, channels, notice, signal, requireDeliveryReceipt: deps.requireDeliveryReceipt });
    let active = true;
    let report: readonly ChannelDelivery[] | undefined;
    const cancel = () => { if (active) { active = false; prepared.cancel(); } };
    const deliveries = deliverNotice({ kind, message: notice, signal, assertCurrent }).then(result => {
      signal?.throwIfAborted(); assertCurrent?.();
      if (!active) throw new Error('Payment notice reception was retired');
      // Retain the actual completed deliveries privately. A later caller
      // cannot turn a failed delivery into a channel eligible to answer.
      report = Object.freeze(result.map(delivery => Object.freeze({ ...delivery })));
      return report;
    }).catch(error => { cancel(); throw error; });
    void deliveries.catch(() => {});
    return Object.freeze({ deliveries, cancel, awaitAnswer(deadlineMs: number) {
      signal?.throwIfAborted(); assertCurrent?.();
      if (!active || report === undefined) throw new Error('Payment notice delivery has not completed');
      return prepared.waitForAnswer({ deadlineMs, channels: report.filter(delivery => delivery.delivered).map(delivery => delivery.channel), deliveries: report });
    } });
  };
  return notifier;
}
