/**
 * Where Tailscale leads to GoodVibes itself, whoever has opened that: a page that comes from there is the web app. Tailscale
 * tells nobody when it opens or closes an address, so it is asked for the requests that need one of them.
 */
import type { TailscaleService } from '@goodvibes/mod-tailscale';

type Asked = Pick<TailscaleService, 'addressesOverSocket' | 'addressesByCommand'>;

/** So long an answer counts that a program had to be started for. Over its socket Tailscale answers at once. */
const COUNTS_MS = 5_000;

export class TailscaleOrigins {
  private service: Promise<Asked> | undefined;
  /** Counts what GoodVibes itself has opened and closed: with another one, no earlier answer counts any more. */
  private changes: () => number = () => 0;
  private found: { readonly turn: number; readonly addresses: readonly string[]; readonly origins: readonly string[] } = { turn: 0, addresses: [], origins: [] };
  /** Counts the questions: an answer never takes the place of one that was asked for later. */
  private turn = 0;
  private running: { readonly changes: number; readonly answered: Promise<void> } | undefined;
  private counts = { changes: 0, until: 0 };

  /** `own` are the addresses of GoodVibes on this computer. */
  constructor(private readonly own: () => ReadonlySet<string>) {}

  /** As they were found last. Only right after `look` are they sure to be right. */
  get known(): readonly string[] {
    return this.found.origins;
  }

  /** Where the web app is opened there, which can be below another page. */
  get addresses(): readonly string[] {
    return this.found.addresses;
  }

  /** Brings `known` and `addresses` up to date. All who ask at the same time get the same answer. */
  look({ isAnew = false }: { /** An answer of before doesn't count. */ readonly isAnew?: boolean } = {}): Promise<void> {
    const changes = this.changes();
    if (!isAnew && this.counts.changes === changes && performance.now() < this.counts.until) return Promise.resolve();
    if (this.running?.changes === changes) return this.running.answered;
    const running = { changes, answered: this.ask(changes) };
    this.running = running;
    const end = (): void => { if (this.running === running) this.running = undefined; };
    running.answered.then(end, end);
    return running.answered;
  }

  private async ask(changes: number): Promise<void> {
    this.service ??= import('@goodvibes/mod-tailscale').then(({ TailscaleService: Service }) => {
      this.changes = () => Service.changes;
      return new Service();
    });
    const service = await this.service;
    const turn = ++this.turn;
    const own = this.own();
    const overSocket = await service.addressesOverSocket(own);
    const addresses = overSocket ?? await service.addressesByCommand(own).catch(() => []);
    if (turn < this.found.turn) return;
    this.found = { turn, addresses, origins: addresses.map((address) => new URL(address).origin) };
    if (!overSocket) this.counts = { changes, until: performance.now() + COUNTS_MS };
  }
}
