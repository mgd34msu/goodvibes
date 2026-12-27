/**
 * Where Tailscale leads to GoodVibes itself, whoever has opened that: a page that comes from there is the web app. Tailscale
 * tells nobody when it opens or closes an address, so it is asked for each request that needs one of them.
 */
import type { TailscaleService } from '@goodvibes/mod-tailscale';

type Asked = Pick<TailscaleService, 'addressesOverSocket' | 'addressesByCommand'>;

export class TailscaleOrigins {
  private service: Promise<Asked> | undefined;
  private found: { readonly turn: number; readonly addresses: readonly string[]; readonly origins: readonly string[] } = { turn: 0, addresses: [], origins: [] };
  /** Counts the questions: an answer never takes the place of one that was asked for later. */
  private turn = 0;
  private running: Promise<void> | undefined;
  private next: Promise<void> | undefined;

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

  /** Brings `known` and `addresses` up to date. */
  async look(): Promise<void> {
    this.service ??= import('@goodvibes/mod-tailscale').then(({ TailscaleService: Service }) => new Service());
    const service = await this.service;
    const turn = ++this.turn;
    const addresses = await service.addressesOverSocket(this.own());
    if (addresses) this.put(turn, addresses);
    else await this.lookByCommand(service);
  }

  /**
   * That starts a program, so only one runs at a time. All who come meanwhile share the one after it: what the running one says
   * can be older than their request.
   */
  private lookByCommand(service: Asked): Promise<void> {
    this.next ??= (async () => {
      await this.running;
      this.running = this.next;
      this.next = undefined;
      const turn = ++this.turn;
      this.put(turn, await service.addressesByCommand(this.own()).catch(() => []));
    })();
    return this.next;
  }

  private put(turn: number, addresses: readonly string[]): void {
    if (turn > this.found.turn) this.found = { turn, addresses, origins: addresses.map((address) => new URL(address).origin) };
  }
}
