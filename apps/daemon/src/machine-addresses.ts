/**
 * How an app gets to the machines of the group from outside, so that it goes on with another one when its own is off. Each
 * machine tells the group its addresses, lets in the pages that come from those of the others, and gives a paired device a
 * way over its relay.
 */
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import type { DaemonContext } from './daemon-context.ts';
import { addressesForDevices } from './device-addresses.ts';
import { machineName } from './mesh-request-client.ts';
import { ALLOWED_ORIGINS_SETTING, readAllowedRemoteOrigins, TUNNEL_HOSTNAME_SETTING } from './remote-origins.ts';

const ADDRESSES_KIND = 'machine.addresses';
const WAY_CALL = 'device.way';

/** Only what begins with https://. Over anything else a browser keeps neither a page nor a sign-in for later. */
const ToldSchema = z.object({
  /** What the machine calls itself to the apps. */
  serviceId: z.string().optional(),
  addresses: z.array(z.string()),
  /** Where the pages that are opened there come from. One can have a * before the domain. */
  origins: z.array(z.string()),
});
type Told = z.infer<typeof ToldSchema>;

const RelayWaySchema = z.object({
  /** Of the code. The app names it the next time, and gets no other one as long as it works. */
  id: z.string(),
  pairing: z.string().optional(),
});

const AskedSchema = z.object({ deviceId: z.string().min(1), knownCode: z.string().optional(), nodeId: z.string().min(1) });
const AnswerSchema = z.object({ told: ToldSchema, relay: z.unknown().optional() });

export interface WayToMachine {
  readonly nodeId: string;
  readonly name: string;
  readonly isThisOne: boolean;
  readonly serviceId?: string | undefined;
  readonly addresses: readonly string[];
  /** Missing while the machine is off, or is on without a relay. */
  readonly relay?: z.infer<typeof RelayWaySchema> | undefined;
}

type Known = Pick<DaemonContext, 'sink' | 'live' | 'host' | 'managedPolicy' | 'tailscaleOrigins' | 'getBoundPort'> & {
  readonly relayUrl: () => string;
  readonly onSetting: (key: string, listener: () => void) => () => void;
};

const NOWHERE: Told = { addresses: [], origins: [] };
const isSecure = (address: string): boolean => address.startsWith('https://');
const aboutWay = (deviceId: string): string => `${WAY_CALL} ${deviceId}`;

export class WaysToMachines {
  private svc: ClusterService | undefined;
  private readonly stops: (() => void)[] = [];
  private originsOfOthers: readonly string[] | undefined;

  constructor(private readonly known: Known) {}

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.originsOfOthers = undefined;
    this.svc = svc ?? undefined;
    if (!svc) return;
    const tell = (): void => {
      this.originsOfOthers = undefined;
      void this.tell();
    };
    svc.onMembers.add(tell);
    this.stops.push(
      () => { svc.onMembers.delete(tell); },
      svc.known.onMet(tell),
      svc.rows.onTaken(ADDRESSES_KIND, () => { this.originsOfOthers = undefined; }),
      svc.calls.handle(WAY_CALL, async (raw) => {
        const { deviceId, knownCode, nodeId } = AskedSchema.parse(raw);
        const [told, relay] = await Promise.all([this.tell(), this.overRelay(deviceId, knownCode)]);
        return { told, ...(relay ? { relay: svc.group.sealFor(nodeId, JSON.stringify(relay), aboutWay(deviceId)) } : {}) };
      }),
      ...[TUNNEL_HOSTNAME_SETTING, ALLOWED_ORIGINS_SETTING].map((key) => this.known.onSetting(key, tell)),
    );
    tell();
  }

  /** The pages of the other machines, which this one lets in as well. */
  origins(): readonly string[] {
    if (this.originsOfOthers) return this.originsOfOthers;
    const { svc } = this;
    if (!svc || !this.isReachable()) return [];
    return (this.originsOfOthers = [...new Set(svc.otherMemberIds().flatMap((nodeId) => this.toldBy(svc, nodeId).origins))]);
  }

  /** For a paired device: all machines of the group, and how it gets to each. None without a group. */
  async forDevice(deviceId: string, knownCodes: Readonly<Record<string, string>>): Promise<WayToMachine[]> {
    const { svc } = this;
    if (!svc || !this.isReachable()) return [];
    const others = svc.otherMemberIds();
    if (others.length === 0) return [];
    const own = svc.group.nodeId;
    return Promise.all([own, ...others].map(async (nodeId) => {
      const isThisOne = nodeId === own;
      const { told, relay } = await (isThisOne ? this.fromHere(deviceId, knownCodes[nodeId]) : this.fromThere(svc, nodeId, deviceId, knownCodes[nodeId]));
      return {
        nodeId,
        name: machineName(svc, nodeId),
        isThisOne,
        ...(told.serviceId === undefined ? {} : { serviceId: told.serviceId }),
        addresses: told.addresses,
        ...(relay ? { relay } : {}),
      };
    }));
  }

  private async fromHere(deviceId: string, knownCode: string | undefined): Promise<Pick<WayToMachine, 'relay'> & { readonly told: Told }> {
    const [told, relay] = await Promise.all([this.tell(), this.overRelay(deviceId, knownCode)]);
    return { told, relay };
  }

  private async fromThere(
    svc: ClusterService, nodeId: string, deviceId: string, knownCode: string | undefined,
  ): Promise<Pick<WayToMachine, 'relay'> & { readonly told: Told }> {
    if (svc.known.isOn(nodeId)) {
      try {
        const answer = AnswerSchema.parse(await svc.known.call(nodeId, WAY_CALL, { deviceId, knownCode, nodeId: svc.group.nodeId }));
        const relay = answer.relay === undefined ? undefined : RelayWaySchema.parse(JSON.parse(svc.group.openSealed(answer.relay, aboutWay(deviceId))));
        return { told: answer.told, relay };
      } catch {
        // It has just gone off. What it said before counts.
      }
    }
    return { told: this.toldBy(svc, nodeId) };
  }

  private toldBy(svc: ClusterService, nodeId: string): Told {
    return ToldSchema.catch(NOWHERE).parse(svc.rows.get(ADDRESSES_KIND, nodeId)?.value);
  }

  private isReachable(): boolean {
    return this.known.managedPolicy?.limits?.allowRemoteAccess !== false;
  }

  /** Tells the group where this machine is reached right now. */
  private async tell(): Promise<Told> {
    const { sink, live, tailscaleOrigins } = this.known;
    const addresses = (await addressesForDevices(this.known).catch(() => undefined))?.filter(isSecure);
    if (sink.isClosed()) return NOWHERE;
    // Tailscale didn't say. What was so before counts.
    if (!addresses) return this.svc ? this.toldBy(this.svc, this.svc.group.nodeId) : NOWHERE;
    const tunnel = live.cloudflareService?.manager.nameInUse();
    const told: Told = {
      ...(sink.serviceId === undefined ? {} : { serviceId: sink.serviceId }),
      addresses,
      origins: this.isReachable()
        ? [...new Set([...readAllowedRemoteOrigins(sink), ...(tunnel ? [`https://${tunnel}`] : []), ...tailscaleOrigins?.known ?? []])].filter(isSecure)
        : [],
    };
    const { svc } = this;
    if (svc?.group.isInGroup()) svc.rows.put(ADDRESSES_KIND, svc.group.nodeId, told);
    return told;
  }

  private async overRelay(deviceId: string, knownId: string | undefined): Promise<WayToMachine['relay']> {
    const { remoteAccessService, relayReachabilityController } = this.known.live;
    if (!remoteAccessService || relayReachabilityController?.snapshot().status !== 'registered') return undefined;
    return remoteAccessService.wayOverRelay({ deviceId, relayUrl: this.known.relayUrl(), knownId });
  }
}
