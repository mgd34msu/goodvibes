import type { Result, TransferError } from './errors.ts';
import type { AccountStore } from './store.ts';

export interface TransferReceipt {
  readonly fromId: string;
  readonly toId: string;
  readonly amountCents: number;
  readonly fromBalanceCents: number;
  readonly toBalanceCents: number;
}

export class AccountService {
  constructor(private readonly store: AccountStore) {}

  transfer(fromId: string, toId: string, amountCents: number): Result<TransferReceipt, TransferError> {
    const fromBal = this.store.getBalance(fromId) ?? 0;
    const toBal = this.store.getBalance(toId) ?? 0;
    this.store.setBalance(fromId, fromBal - amountCents);
    this.store.setBalance(toId, toBal + amountCents);
    return {
      ok: true,
      value: {
        fromId,
        toId,
        amountCents,
        fromBalanceCents: fromBal - amountCents,
        toBalanceCents: toBal + amountCents,
      },
    };
  }
}
