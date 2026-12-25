import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { UsageClient, UsageMachine } from '@goodvibes/client-runtime/usage-history';
import type { CliMultiHostController } from './cli-hosts.ts';

const IDLE_MS = 60_000;

/** A machine the terminal is not working on. It is connected to when it is asked something, and left again soon after. */
class OtherMachine implements UsageClient {
  private connecting: Promise<GoodVibesClient> | undefined;
  private asking = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly connect: () => Promise<GoodVibesClient>) {}

  async call(...[method, params, options]: Parameters<UsageClient['call']>): Promise<unknown> {
    clearTimeout(this.idleTimer);
    this.asking += 1;
    const connecting = this.connecting ??= this.connect();
    try {
      const client = await connecting.catch((err: unknown) => {
        if (this.connecting === connecting) this.connecting = undefined;
        throw err;
      });
      return await client.call(method, params, options);
    } finally {
      this.asking -= 1;
      if (this.asking === 0) {
        this.idleTimer = setTimeout(() => this.disconnect(), IDLE_MS);
        this.idleTimer.unref();
      }
    }
  }

  disconnect(): void {
    clearTimeout(this.idleTimer);
    const { connecting } = this;
    this.connecting = undefined;
    connecting?.then((client) => client.dispose(), () => {});
  }
}

/** Every machine whose usage the terminal can show. */
export class TerminalUsageMachines {
  private readonly others = new Map<string, OtherMachine>();

  constructor(private readonly hosts: CliMultiHostController) {}

  list(): readonly UsageMachine[] {
    return this.hosts.listOwnHosts().map(({ id, label, active, status }) => ({
      id,
      name: label,
      client: active ? this.hosts.getActiveClient() : this.other(id),
      isReachable: active || status === 'online' || status === 'draining',
    }));
  }

  disconnect(): void {
    for (const other of this.others.values()) other.disconnect();
  }

  private other(id: string): OtherMachine {
    const known = this.others.get(id) ?? new OtherMachine(() => this.hosts.connectBeside(id));
    this.others.set(id, known);
    return known;
  }
}
