import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { checkoutRepriceBattery } from './batteries.ts';
import { assertNoRawCardOrCvv } from './checkout-flow.ts';
import { formatMinorUnits, type MinorUnits } from './money.ts';

export interface RepriceCheckoutInput {
  readonly approvedTotalMinor: MinorUnits;
  readonly newTotalMinor: MinorUnits;
  readonly currency: string;
  readonly approvedItemsSummary: string;
  readonly reason: string;
  readonly maxAutoIncreaseMinor?: MinorUnits | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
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
  assertNoRawCardOrCvv(input.approvedItemsSummary, 'approvedItemsSummary');
  assertNoRawCardOrCvv(input.reason, 'reason');
  const extra = input.getExtraSecrets?.();
  const safeApprovedItems = redactLocalText(input.approvedItemsSummary, extra);
  const safeReason = redactLocalText(input.reason, extra);
  const deltaMinor = input.newTotalMinor - input.approvedTotalMinor;
  const formattedApproved = formatMinorUnits(input.approvedTotalMinor, input.currency);
  const formattedNew = formatMinorUnits(input.newTotalMinor, input.currency);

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
      reason: `Checkout total increased from ${formattedApproved} to ${formattedNew} (+${formatMinorUnits(deltaMinor, input.currency)}), requiring fresh owner approval.`,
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

  const run = await checkoutRepriceBattery.run(
    input.judgmentPort,
    {
      approvedTotal: formattedApproved,
      newTotal: formattedNew,
      approvedItems: safeApprovedItems,
      reason: safeReason,
    },
    { site: 'mod-payments.checkout-reprice' },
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
}
