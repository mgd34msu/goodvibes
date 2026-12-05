export interface AccountStore {
  getBalance(id: string): number | undefined;
  setBalance(id: string, cents: number): void;
}

export class MemoryAccountStore implements AccountStore {
  private readonly balances = new Map<string, number>();

  constructor(initial: Record<string, number>) {
    for (const [id, cents] of Object.entries(initial)) {
      this.balances.set(id, cents);
    }
  }

  getBalance(id: string): number | undefined {
    return this.balances.get(id);
  }

  setBalance(id: string, cents: number): void {
    this.balances.set(id, cents);
  }
}
