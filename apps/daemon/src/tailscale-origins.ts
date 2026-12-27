/**
 * Where Tailscale leads to GoodVibes itself, whoever has opened that: a page that comes from there is the web app. Tailscale
 * tells nobody when it opens or closes an address, so it is asked for each request that needs one of them.
 */
import type { TailscaleService } from '@goodvibes/mod-tailscale';

/** The command of Tailscale starts a program, so its answer is for everybody who needs it within this time. */
const COMMAND_HOLDS_MS = 1_000;

type Origins = readonly string[];

export class TailscaleOrigins {
  private service: Promise<Pick<TailscaleService, 'originsOf'>> | undefined;
  private overSocket: Origins = [];
  private byCommand: Origins = [];
  private command: { readonly done: Promise<void>; until: number } | undefined;

  /** `own` are the addresses of GoodVibes on this computer. */
  constructor(private readonly own: () => ReadonlySet<string>) {}

  /** As they were found last. Only what a look was just made for is sure to be one still. */
  get known(): Origins {
    return [...this.overSocket, ...this.byCommand];
  }

  /** Brings `known` up to date. The command is asked only where the socket doesn't give what `isEnough`. */
  async look(isEnough: (found: Origins) => boolean): Promise<void> {
    this.service ??= import('@goodvibes/mod-tailscale').then(({ TailscaleService: Service }) => new Service());
    const service = await this.service;
    this.overSocket = await service.originsOf(this.own(), 'socket');
    if (isEnough(this.overSocket)) return;
    if (!this.command || performance.now() >= this.command.until) {
      const command = { done: Promise.resolve(), until: Infinity };
      command.done = service.originsOf(this.own(), 'command').catch((): Origins => []).then((found) => {
        this.byCommand = found;
        command.until = performance.now() + COMMAND_HOLDS_MS;
      });
      this.command = command;
    }
    await this.command.done;
  }
}
