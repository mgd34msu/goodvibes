/** MCP servers for an OpenCode that cannot reach them itself, because it is on another computer or in a container. */
import { doneOrAborted, type DriverMcpServerSpec } from '@goodvibes/driver-core';
import { AttachedServers } from './attached-servers.ts';
import { FarGateway, type TerminalRecord } from './far-gateway.ts';
import { giveServers, listServers, type ServerList } from './session-servers.ts';

/** From 2.1.4 on OpenCode takes servers over a connection. Every other one gets an address for them on its own computer. */
export class BroughtServers {
  private readonly attached: AttachedServers;
  private attachedNames: readonly string[] = [];
  private gateway: FarGateway | undefined;
  /** Those with an address there, by name, and the port OpenCode was told. */
  private readonly there = new Map<string, { readonly path: string; port: number }>();
  /** Those that could not be brought there, for the next message to try again. */
  private missing: readonly DriverMcpServerSpec[] = [];
  private readonly names = new Set<string>();
  private readonly closing = new AbortController();
  private working: Promise<unknown> = Promise.resolve();
  /** Why OpenCode does not have them. */
  problem: string | undefined;

  /** `beforeGiving` is told the names that OpenCode is about to have in its list. */
  constructor(
    private readonly list: ServerList,
    private readonly record: TerminalRecord,
    private readonly beforeGiving: (names: readonly string[]) => void = () => {},
  ) {
    this.attached = new AttachedServers(list);
  }

  /** The names of those OpenCode took. */
  open(specs: readonly DriverMcpServerSpec[], signal?: AbortSignal): Promise<readonly string[]> {
    for (const { id } of specs) this.names.add(id);
    return this.atWork(this.bring(specs, signal ? AbortSignal.any([signal, this.closing.signal]) : this.closing.signal));
  }

  /** Before each message, those that were taken are there again, and those that could not be brought are tried once more. */
  ensure(): Promise<void> {
    return this.atWork(this.bringBack());
  }

  has(name: string): boolean {
    return this.names.has(name);
  }

  /** OpenCode is given nothing after this. */
  async stop(): Promise<void> {
    this.closing.abort();
    await this.working;
  }

  /** Whoever chose the names has taken them out of OpenCode's list before. */
  async close(): Promise<void> {
    this.attached.close();
    for (const name of this.there.keys()) this.forget(name);
    await this.letGo();
  }

  private atWork<T>(work: Promise<T>): Promise<T> {
    this.working = work.catch(() => {});
    return work;
  }

  private async bring(specs: readonly DriverMcpServerSpec[], signal: AbortSignal): Promise<readonly string[]> {
    signal.throwIfAborted();
    const attached = this.list.generation === 'v2' ? await this.attached.open(specs, signal) : [];
    this.attachedNames = [...this.attachedNames, ...attached];
    const left = specs.filter(({ id }) => !attached.includes(id));
    signal.throwIfAborted();
    if (left.length === 0) {
      this.problem = undefined;
      if (this.there.size === 0) await this.letGo();
      return attached;
    }
    this.gateway ??= FarGateway.hold(this.list, this.record);
    await this.reach(this.gateway, signal);
    if (this.problem !== undefined) {
      this.missing = left;
      return attached;
    }
    for (const spec of left) this.there.set(spec.id, { path: this.gateway.add(spec), port: 0 });
    this.beforeGiving(left.map(({ id }) => id));
    const taken = await this.give(this.gateway, left.map(({ id }) => id));
    // One that OpenCode does not get to work either way has a fault of its own.
    for (const { id } of left) if (!taken.includes(id)) this.forget(id);
    if (this.there.size === 0) await this.letGo();
    return [...attached, ...taken];
  }

  private async bringBack(): Promise<void> {
    const { signal } = this.closing;
    await this.attached.ensure(this.attachedNames, signal);
    if (this.missing.length > 0) {
      const again = this.missing;
      this.missing = [];
      await this.bring(again, signal);
      return;
    }
    const { gateway, there } = this;
    if (!gateway || there.size === 0) return;
    await this.reach(gateway, signal);
    if (this.problem !== undefined) return;
    const states = await listServers(this.list);
    const gone = [...there].filter(([name, { port }]) => port !== gateway.port || (states.get(name) ?? 'failed') === 'failed');
    signal.throwIfAborted();
    if (gone.length > 0) await this.give(gateway, gone.map(([name]) => name));
  }

  private async reach(gateway: FarGateway, signal: AbortSignal): Promise<void> {
    const opening = gateway.open();
    await doneOrAborted(opening, signal);
    signal.throwIfAborted();
    this.problem = await opening;
  }

  private forget(name: string): void {
    const server = this.there.get(name);
    if (server) this.gateway?.remove(server.path);
    this.there.delete(name);
  }

  private async letGo(): Promise<void> {
    const { gateway } = this;
    this.gateway = undefined;
    await gateway?.release();
  }

  /** Not broken off once begun: OpenCode would go on connecting to one that is taken away already. */
  private async give(gateway: FarGateway, names: readonly string[]): Promise<readonly string[]> {
    const specs = names.flatMap((id) => {
      const server = this.there.get(id);
      if (!server) return [];
      server.port = gateway.port;
      return [{ id, ...gateway.at(server.path) }];
    });
    return (await giveServers(this.list, specs)).taken;
  }
}
