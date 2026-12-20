import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { checkoutRepriceBattery } from './batteries.ts';
import { assertNoRawCardOrCvv } from './checkout-flow.ts';
import { formatMinorUnits, normalizeCurrencyCode, type MinorUnits } from './money.ts';
import { unrefTimer } from '@goodvibes/contracts';

export interface RepriceCheckoutInput {
  readonly approvedTotalMinor: MinorUnits;
  readonly newTotalMinor: MinorUnits;
  readonly currency: string;
  readonly approvedItemsSummary: string;
  readonly reason: string;
  readonly maxAutoIncreaseMinor?: MinorUnits | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface RepriceCheckoutDecision {
  readonly action: 'continue' | 'reapprove' | 'abort';
  readonly deltaMinor: MinorUnits;
  readonly formattedApproved: string;
  readonly formattedNew: string;
  readonly evaluatedBy: 'deterministic' | 'system-one';
  readonly reason: string;
}

/**
 * Checkout repricing policy lifted from v3 `platform/payments/checkout-repricing.ts`:
 * - Price drop or unchanged (`newTotalMinor <= approvedTotalMinor`): safe to continue.
 * - Any increase above `maxAutoIncreaseMinor` (default 0 — strict exact-total enforcement unless
 *   a small tax tolerance is explicitly configured) forces owner re-approval (`reapprove`).
 * - Within an explicit tolerance, consults `checkoutRepriceBattery` (fail-closed to `reapprove`
 *   if no System One port or non-act reading).
 */
export async function repriceCheckout(input: RepriceCheckoutInput): Promise<RepriceCheckoutDecision> {
  const currency = normalizeCurrencyCode(input.currency);
  assertNoRawCardOrCvv(input.approvedItemsSummary, 'approvedItemsSummary');
  assertNoRawCardOrCvv(input.reason, 'reason');
  const extra = input.getExtraSecrets?.();
  const safeApprovedItems = redactLocalText(input.approvedItemsSummary, extra);
  const safeReason = redactLocalText(input.reason, extra);
  if (
    typeof input.approvedTotalMinor !== 'number'
    || !Number.isSafeInteger(input.approvedTotalMinor)
    || input.approvedTotalMinor < 0
  ) {
    return {
      action: 'abort',
      deltaMinor: 0,
      formattedApproved: 'invalid',
      formattedNew:
        typeof input.newTotalMinor === 'number' && Number.isSafeInteger(input.newTotalMinor)
          ? formatMinorUnits(input.newTotalMinor, currency)
          : 'invalid',
      evaluatedBy: 'deterministic',
      reason: 'Invalid approvedTotalMinor: expected a safe non-negative integer.',
    };
  }
  if (
    typeof input.newTotalMinor !== 'number'
    || !Number.isSafeInteger(input.newTotalMinor)
  ) {
    return {
      action: 'abort',
      deltaMinor: 0,
      formattedApproved: formatMinorUnits(input.approvedTotalMinor, currency),
      formattedNew: 'invalid',
      evaluatedBy: 'deterministic',
      reason: 'Invalid newTotalMinor: expected a safe integer.',
    };
  }
  const rawDeltaMinor = input.newTotalMinor - input.approvedTotalMinor;
  const deltaMinor = Number.isSafeInteger(rawDeltaMinor) ? rawDeltaMinor : -Number.MAX_SAFE_INTEGER;
  const formattedApproved = formatMinorUnits(input.approvedTotalMinor, currency);
  const formattedNew = formatMinorUnits(input.newTotalMinor, currency);

  if (input.newTotalMinor < 0) {
    return {
      action: 'abort',
      deltaMinor,
      formattedApproved,
      formattedNew,
      evaluatedBy: 'deterministic',
      reason: 'Negative checkout total after repricing.',
    };
  }

  if (
    input.maxAutoIncreaseMinor !== undefined
    && (
      typeof input.maxAutoIncreaseMinor !== 'number'
      || !Number.isSafeInteger(input.maxAutoIncreaseMinor)
    )
  ) {
    return {
      action: 'reapprove',
      deltaMinor,
      formattedApproved,
      formattedNew,
      evaluatedBy: 'deterministic',
      reason: 'Invalid maxAutoIncreaseMinor: expected a safe integer; requiring fresh owner approval.',
    };
  }

  if (deltaMinor <= 0) {
    return {
      action: 'continue',
      deltaMinor,
      formattedApproved,
      formattedNew,
      evaluatedBy: 'deterministic',
      reason: deltaMinor === 0
        ? `Checkout total unchanged at ${formattedNew}.`
        : `Checkout total decreased from ${formattedApproved} to ${formattedNew}.`,
    };
  }

  const maxAutoIncrease = Math.max(0, input.maxAutoIncreaseMinor ?? 0);
  if (deltaMinor > maxAutoIncrease) {
    return {
      action: 'reapprove',
      deltaMinor,
      formattedApproved,
      formattedNew,
      evaluatedBy: 'deterministic',
      reason: `Checkout total increased from ${formattedApproved} to ${formattedNew} (+${formatMinorUnits(deltaMinor, currency)}), requiring fresh owner approval.`,
    };
  }

  if (!input.judgmentPort) {
    return {
      action: 'reapprove',
      deltaMinor,
      formattedApproved,
      formattedNew,
      evaluatedBy: 'deterministic',
      reason: 'Checkout total increased and no System One port is available to verify repricing intent; owner re-approval required.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Checkout repricing evaluation timed out')), 15_000);
  unrefTimer(timer);
  const onAbort = (): void => controller.abort(input.signal?.reason);
  if (input.signal) {
    if (input.signal.aborted) controller.abort(input.signal.reason);
    else input.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const run = await checkoutRepriceBattery.run(
      input.judgmentPort,
      {
        approvedTotal: formattedApproved,
        newTotal: formattedNew,
        approvedItems: safeApprovedItems,
        reason: safeReason,
      },
      { site: 'mod-payments.checkout-reprice', signal: controller.signal },
    );
    const reading = run.readings.within_intent;
    if (reading.outcome === 'act' && reading.verdict === 'yes') {
      run.recordAction('reprice:continue');
      return {
        action: 'continue',
        deltaMinor,
        formattedApproved,
        formattedNew,
        evaluatedBy: 'system-one',
        reason: `Repricing within authorized intent (${formattedApproved} -> ${formattedNew}): ${safeReason}`,
      };
    }
    run.recordAction('reprice:reapprove');
    return {
      action: 'reapprove',
      deltaMinor,
      formattedApproved,
      formattedNew,
      evaluatedBy: 'system-one',
      reason: `Repricing from ${formattedApproved} to ${formattedNew} requires owner re-approval.`,
    };
  } catch {
    return {
      action: 'reapprove',
      deltaMinor,
      formattedApproved,
      formattedNew,
      evaluatedBy: 'deterministic',
      reason: `System One repricing evaluation unavailable for ${formattedApproved} -> ${formattedNew}; owner re-approval required.`,
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}
