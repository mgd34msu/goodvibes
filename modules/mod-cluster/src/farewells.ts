/**
 * What a machine has to tell others with which it has no link any more: one that was removed from the group while it was
 * away, that it was; and once this machine has left its group, the others of that group, that it has.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { unrefTimer } from '@goodvibes/contracts';
import { elapsedMs } from '@goodvibes/kernel';
import { isValidAuthorityEntry, logicalMemberNodeId, notAfter, type AuthorityEntry } from './authority-record.ts';
import { signWithIdentity, verifyWithIdentity } from './group-crypto.ts';
import type { WsMeshTransport } from './mesh-transport.ts';
import {
  ASKS_THE_TIME, type ClusterSecretStore, type Goodbye, type InboundAuthAttempt, type InboundAuthDecision, type MeshTime,
} from './mesh-types.ts';
import { canonicalJson } from './protocol-envelope.ts';

const FAREWELLS_SECRET_KEY = 'GOODVIBES_CLUSTER_FAREWELLS';

/** A machine that was away hears of it after a twentieth of that time at the latest. */
const TRIES_PER_TIME_AWAY = 20;
const FIRST_DELAY_MS = 2_000;
const MAX_DELAY_MS = 15 * 60_000;
/** Whoever has understood it closes the connection before that. */
export const HEARD_MS = 5_000;
/** Of a machine that joined and left again and again. */
const MAX_ENTRIES = 16;

const RecipientSchema = z.object({
  id: z.string().min(1),
  /** The keys by which the group knows it. */
  publicPems: z.array(z.string()),
  addresses: z.array(z.string()),
  /** It was sent to that machine, which has not said yet that it knows. */
  isTold: z.boolean().optional(),
});
export type FarewellRecipient = z.infer<typeof RecipientSchema>;

const FarewellSchema = z.object({
  groupId: z.string().min(1),
  /** The machine that is no longer in the group. */
  gone: z.string().min(1),
  /** The proof of it. */
  entries: z.array(z.custom<AuthorityEntry>(isValidAuthorityEntry)).min(1),
  /** Only when that is this machine: the key by which the others know it. */
  privatePem: z.string().optional(),
  to: z.array(RecipientSchema),
});
type Farewell = z.infer<typeof FarewellSchema>;

export interface FarewellsPort {
  readonly nodeId: string;
  readonly secretStore: ClusterSecretStore;
  /** The time of the group this machine is in or was in. */
  now(): number;
  /** The group this machine belongs to. */
  groupId(): string | null;
  /** Signs with the key by which the machines of that group know this one. */
  sign(payload: string): string;
  isMember(nodeId: string): boolean;
  /** Whether this machine or one of its group is at that address now. */
  isInUse(address: string): boolean;
  openTransport(): WsMeshTransport;
}

/**
 * `heard`: that machine has said itself that it knows. `told`: it has proved who it is and was sent the news.
 * `refused`: a GoodVibes is there that has nothing to do with this machine. It may be another one, or have heard the news.
 */
type Outcome = 'heard' | 'told' | 'refused' | 'unreached';

function parseFrame(raw: string): Record<string, unknown> | undefined {
  try {
    const frame: unknown = JSON.parse(raw);
    return frame !== null && typeof frame === 'object' && !Array.isArray(frame) ? { ...frame } : undefined;
  } catch {
    return undefined;
  }
}

function isSignedBy(publicPems: readonly string[], { signature, ...signed }: Record<string, unknown>): boolean {
  if (typeof signature !== 'string') return false;
  const payload = canonicalJson(signed);
  return publicPems.some((pem) => verifyWithIdentity(pem, payload, signature));
}

export class Farewells {
  private farewells: Farewell[];
  private kept: string | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dueAt = 0;
  /** When it began to try: at its start, and after every sleep. */
  private tryingSince = 0;
  private isTrying = false;
  private isStopped = false;

  constructor(private readonly port: FarewellsPort) {
    this.kept = port.secretStore.get(FAREWELLS_SECRET_KEY);
    this.farewells = this.kept === null ? [] : z.object({ all: z.array(FarewellSchema) }).safeParse(parseFrame(this.kept)).data?.all ?? [];
  }

  start(): void {
    this.tryingSince = elapsedMs();
    this.plan(0);
  }

  stop(): void {
    this.isStopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Another machine was removed from the group. It may not have heard of it. Without an address it has to come here, and any member tells it then. */
  removed(gone: string, tombstones: readonly AuthorityEntry[], addresses: readonly string[]): void {
    const groupId = this.port.groupId();
    const entries = tombstones.slice(0, MAX_ENTRIES);
    if (groupId === null || entries.length === 0 || addresses.length === 0) return;
    const publicPems = entries.flatMap(({ state }) => (typeof state['identityPublicPem'] === 'string' ? [state['identityPublicPem']] : []));
    this.add({ groupId, gone, entries, to: [{ id: gone, publicPems, addresses: [...addresses] }] });
    this.plan(0);
  }

  /**
   * This machine leaves its group. `tellLinked` tells one of the others over its link and says whether it has heard it.
   * Those that have not, or may not have, are told later.
   */
  async left(goodbye: Goodbye, to: readonly FarewellRecipient[], tellLinked: (peerId: string, notice: string) => Promise<boolean>): Promise<void> {
    const entries = goodbye.entries.slice(0, MAX_ENTRIES);
    const farewell: Farewell = { ...goodbye, entries, gone: this.port.nodeId, to: to.map((recipient) => ({ ...recipient })) };
    // Kept first: this machine may end in the middle.
    this.add(farewell);
    const notice = this.notice(farewell, this.port.now());
    await Promise.all([...farewell.to].map(async (recipient) => {
      if (await tellLinked(recipient.id, notice)) this.settle(farewell, recipient);
    }));
    this.keep();
    this.plan(0);
  }

  /** Whether machines of a former group may still ask for this one. */
  isAwaited(): boolean {
    return this.farewells.some((farewell) => farewell.gone === this.port.nodeId && !this.isOver(farewell));
  }

  /** The answer to a machine that connects to this one and is to be told something; undefined for all others. */
  answer({ raw, challenge }: InboundAuthAttempt): InboundAuthDecision | undefined {
    if (this.farewells.length === 0) return undefined;
    const frame = parseFrame(raw);
    if (frame?.['kind'] !== 'mesh.auth' || frame['targetNodeId'] !== this.port.nodeId || frame['challenge'] !== challenge) return undefined;
    const { ts } = frame;
    if (typeof ts !== 'number') return undefined;
    for (const farewell of this.farewells) {
      if (farewell.groupId !== frame['groupId'] || this.isOver(farewell)) continue;
      const recipient = farewell.to.find(({ id, publicPems }) => id === frame['nodeId'] && isSignedBy(publicPems, frame));
      if (!recipient) continue;
      const rejectionNoticeRaw = this.notice(farewell, ts);
      this.settle(farewell, recipient);
      this.keep();
      return { authenticated: false, consumed: true, rejectionNoticeRaw, closeAfterNotice: true };
    }
    return undefined;
  }

  private add(farewell: Farewell): void {
    this.farewells = this.farewells.filter(({ groupId, gone }) => groupId !== farewell.groupId || gone !== farewell.gone);
    this.farewells.push(farewell);
    this.keep();
    this.tryingSince = elapsedMs();
  }

  /** That machine need not be told any more. */
  private settle(farewell: Farewell, recipient: FarewellRecipient): void {
    farewell.to = farewell.to.filter((other) => other !== recipient);
    this.prune();
  }

  /** The machine is back in the group, or this one has no say in that group any more. */
  private isOver({ groupId, gone }: Farewell): boolean {
    const isInIt = this.port.groupId() === groupId;
    return gone === this.port.nodeId ? isInIt : !isInIt || this.port.isMember(gone);
  }

  private prune(): void {
    this.farewells = this.farewells.filter((farewell) => farewell.to.length > 0 && !this.isOver(farewell));
  }

  private keep(): void {
    const kept = this.farewells.length > 0 ? JSON.stringify({ all: this.farewells }) : null;
    if (kept === this.kept) return;
    if (kept === null) this.port.secretStore.delete(FAREWELLS_SECRET_KEY);
    else this.port.secretStore.set(FAREWELLS_SECRET_KEY, kept, 'daemon-needed');
    this.kept = kept;
  }

  private plan(delay: number): void {
    if (this.isStopped || this.isTrying) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.farewells.some(({ to }) => to.some(({ addresses }) => addresses.length > 0))) return;
    this.dueAt = elapsedMs() + delay;
    this.timer = setTimeout(() => void this.tryAll(), delay);
    unrefTimer(this.timer);
  }

  private async tryAll(): Promise<void> {
    this.timer = null;
    const now = elapsedMs();
    // This machine was asleep: the others may be there again only a moment later.
    if (now - this.dueAt > 5 * FIRST_DELAY_MS) this.tryingSince = now;
    this.prune();
    this.isTrying = true;
    let isOneToldNow = false;
    try {
      const attempts = this.farewells.flatMap((farewell) => farewell.to.map(async (recipient) => {
        const wasTold = recipient.isTold === true;
        await this.tryOne(farewell, recipient);
        isOneToldNow ||= !wasTold && recipient.isTold === true;
      }));
      await Promise.all(attempts);
      if (!this.isStopped) this.keep();
    } finally {
      this.isTrying = false;
      const sinceStart = (elapsedMs() - this.tryingSince) / TRIES_PER_TIME_AWAY;
      this.plan(isOneToldNow ? FIRST_DELAY_MS : Math.min(MAX_DELAY_MS, Math.max(FIRST_DELAY_MS, sinceStart)));
    }
  }

  private async tryOne(farewell: Farewell, recipient: FarewellRecipient): Promise<void> {
    for (const address of recipient.addresses) {
      if (this.port.isInUse(address)) continue;
      const outcome = await this.tell(farewell, recipient, address);
      if (this.isStopped) return;
      if (outcome === 'heard' || (outcome === 'refused' && recipient.isTold)) {
        this.settle(farewell, recipient);
        return;
      }
      if (outcome === 'told') {
        // It is asked once more whether it has heard it.
        recipient.isTold = true;
        return;
      }
    }
  }

  private signerOf({ privatePem }: Farewell): (payload: string) => string {
    return privatePem === undefined ? (payload) => this.port.sign(payload) : (payload) => signWithIdentity(privatePem, payload);
  }

  /** `at`: what time it is to the machine that gets it. */
  private notice(farewell: Farewell, at: number): string {
    const issuedAt = Math.max(0, Math.floor(at));
    const { groupId } = farewell;
    const delta = { groupId, senderNodeId: this.port.nodeId, entries: farewell.entries.map((entry) => notAfter(entry, issuedAt)), issuedAt };
    return JSON.stringify({ kind: 'authority.signed', delta: { ...delta, signature: this.signerOf(farewell)(canonicalJson(delta)) } });
  }

  /** Connects to that machine as the member that this one still is to it. */
  private async tell(farewell: Farewell, { id, publicPems }: FarewellRecipient, url: string): Promise<Outcome> {
    const { groupId, gone } = farewell;
    const { nodeId } = this.port;
    const clientChallenge = randomBytes(16).toString('base64url');
    let challenge: unknown;
    let theirTime = this.port.now();
    let hasHeard = false;
    const transport = this.port.openTransport();
    try {
      const sign = this.signerOf(farewell);
      transport.setCanAuthenticateOutboundPeer(() => true);
      transport.setOutboundAuthenticator(({ raw }) => {
        const frame = parseFrame(raw);
        if (frame?.['kind'] !== 'mesh.auth.ok') return { authenticated: false, consumed: false };
        const isAnswer = frame['groupId'] === groupId && frame['nodeId'] === id && frame['targetNodeId'] === nodeId
          && challenge !== undefined && frame['challenge'] === challenge && frame['clientChallenge'] === clientChallenge;
        if (typeof frame['ts'] === 'number') theirTime = frame['ts'];
        return { authenticated: isAnswer && isSignedBy(publicPems, frame), peerId: id, consumed: true };
      });
      transport.onMessage((_, raw) => {
        const frame = parseFrame(raw);
        if (frame?.['kind'] === 'mesh.challenge' && typeof frame['challenge'] === 'string' && challenge === undefined) {
          ({ challenge } = frame);
          const ts = this.port.now();
          // That one keeps its own time: this machine may be in another group by now.
          const time: MeshTime | { readonly ts: number } = frame['challenge'].startsWith(ASKS_THE_TIME)
            ? { ts, time: { isSure: false, isNew: true }, sentUpTo: 0 }
            : { ts };
          const auth = { kind: 'mesh.auth', groupId, nodeId, targetNodeId: id, challenge, clientChallenge, ...time };
          transport.sendHandshakeFrame(id, JSON.stringify({ ...auth, signature: sign(canonicalJson(auth)) }));
        } else if (frame?.['kind'] === 'authority.signed') {
          hasHeard ||= this.saysGone(frame['delta'], gone, publicPems);
        }
      });
      const isClosed = new Promise<void>((resolve) => { transport.onPeerDisconnected(() => resolve()); });
      await transport.connectPeer({ peerId: id, url }, { localNodeId: nodeId });
      transport.send(id, this.notice(farewell, theirTime));
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([isClosed, new Promise<void>((resolve) => { timer = setTimeout(resolve, HEARD_MS); })]);
      clearTimeout(timer);
      return hasHeard ? 'heard' : 'told';
    } catch {
      if (hasHeard) return 'heard';
      return challenge === undefined ? 'unreached' : 'refused';
    } finally {
      transport.dispose();
    }
  }

  /** Whether a machine says itself that it knows. */
  private saysGone(delta: unknown, gone: string, publicPems: readonly string[]): boolean {
    const said = z.object({ entries: z.array(z.custom<AuthorityEntry>(isValidAuthorityEntry)) }).passthrough().safeParse(delta).data;
    return said !== undefined && isSignedBy(publicPems, said)
      && said.entries.some((entry) => entry.kind === 'member' && entry.revoked !== undefined && logicalMemberNodeId(entry) === gone);
  }
}
