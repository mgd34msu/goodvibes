/** The user's machines as a group: what both apps read of it, do in it and say about it. */
import type { ProgramRpcCall } from './program-models.ts';

export interface GroupMachine {
  readonly id: string;
  readonly name: string;
  readonly isThis: boolean;
  readonly isConnected: boolean;
  /** This machine knows where it is and keeps trying. */
  readonly isTried: boolean;
}

export interface MachineGroup {
  /** Its name. Missing while this machine is in none. */
  readonly name?: string | undefined;
  /** The name of the group it was in until another machine removed it. */
  readonly removedFrom?: string | undefined;
  /** What this machine is called. */
  readonly machine: string;
  readonly machines: readonly GroupMachine[];
  readonly reachable: {
    readonly isOn: boolean;
    /** Where the others reach this machine, or would. */
    readonly port: number;
    /** Why they can't although it is on. */
    readonly problem?: string | undefined;
  };
}

interface ClusterStatus {
  readonly group: {
    readonly inGroup: boolean;
    readonly nodeId: string;
    readonly label: string;
    readonly groupName: string | null;
    readonly removedFrom?: string | undefined;
    readonly members: ReadonlyArray<{ readonly nodeId: string; readonly label: string; readonly revoked: boolean }>;
  };
  readonly mesh: {
    readonly reachable: MachineGroup['reachable'];
    readonly connectedPeers: readonly string[];
    readonly waitingPeers: readonly string[];
  };
}

export async function readMachineGroup(call: ProgramRpcCall): Promise<MachineGroup> {
  const { group, mesh } = await call('cluster.status', {}) as ClusterStatus;
  const connected = new Set(mesh.connectedPeers);
  const tried = new Set(mesh.waitingPeers);
  return {
    name: group.inGroup ? group.groupName ?? undefined : undefined,
    removedFrom: group.removedFrom,
    machine: group.label,
    // One that was removed still has the list of that time.
    machines: (group.inGroup ? group.members : []).filter(({ revoked }) => !revoked).map(({ nodeId, label }) => ({
      id: nodeId,
      name: label,
      isThis: nodeId === group.nodeId,
      isConnected: connected.has(nodeId),
      isTried: tried.has(nodeId),
    })),
    reachable: mesh.reachable,
  };
}

export const MACHINE_GROUP_WORDS = {
  about: 'Machines in a group share your schedules, chat channels and never-run rules, and can take work from each other.',
  reachable: 'Reachable for the other machines',
  aboutReachable: 'They connect by themselves then. Of two machines, one that is reachable is enough.',
  port: 'Port',
  create: 'Create a group…',
  groupName: 'Name of the group',
  newKey: 'New join key…',
  aboutNewKey: 'The machines of the group stay in it. To let another one in you need the new key from then on; the old one no longer works.',
  shownKey: 'This is the join key. You need it to let another machine in. Copy it now, it is not shown again.',
  joinKey: 'Join key of the group',
  letIn: 'Let a machine in…',
  join: 'Join a group…',
  request: 'Request of this machine',
  aboutRequest: 'Copy it, and paste it on a machine of the group.',
  typedRequest: 'Request of the new machine',
  answer: 'Answer for the new machine',
  typedAnswer: 'Answer from the machine of the group',
  connect: 'Connect by address…',
  aboutAddress: 'As this machine reaches it: its name or number in your network, or the end of a tunnel.',
  leave: 'Leave the group…',
  aboutLeaving: 'This machine keeps its chats and settings and no longer gets anything from the group. The others go on without it.',
  remove: 'Remove from the group…',
} as const;

/** Said on a machine that another one has removed from its group. */
export const aboutBeingRemoved = (group: string): string => `This machine was removed from the group "${group}".`;

export const aboutRemovingMachine = (name: string): string =>
  `"${name}" no longer gets anything from the group. To let it in again later, make a new join key first.`;

export function machineLine({ isThis, isConnected, isTried }: GroupMachine): string {
  if (isThis) return 'this machine';
  if (isConnected) return 'connected';
  return isTried ? 'not connected; GoodVibes keeps trying' : 'not connected';
}

/** Said when no machine of the two knows where the other one is. */
export function unreachableLine({ machines, reachable }: MachineGroup): string | undefined {
  if (reachable.isOn) return undefined;
  const names = machines.filter(({ isThis, isConnected, isTried }) => !isThis && !isConnected && !isTried).map(({ name }) => `"${name}"`);
  if (names.length === 0) return undefined;
  return `This machine and ${names.join(', ')} can't reach each other. Make this one reachable, or the other one there.`;
}

const PORT = 4890;

/** What the person typed for a machine, as a whole address: `ws://` and the port are filled in where they are missing. */
export function machineAddress(typed: string): string {
  const text = typed.trim();
  const scheme = /^[a-z][a-z\d+.-]*:\/\//i.exec(text)?.[0].toLowerCase();
  if (scheme) return `${scheme.replace('http', 'ws')}${text.slice(scheme.length)}`;
  const [place = '', ...path] = text.split('/');
  const isBareIpv6 = !place.startsWith('[') && place.split(':').length > 2;
  const host = isBareIpv6 ? `[${place}]` : place;
  const hasPort = /:\d+$/.test(host) && !host.endsWith(']');
  return `ws://${host}${hasPort ? '' : `:${PORT}`}${path.length > 0 ? `/${path.join('/')}` : ''}`;
}

/** Brings a machine into the group in one go, when the app is connected with it and with a machine of the group. */
export async function joinInOneGo({ newMachine, member, joinKey }: {
  readonly newMachine: ProgramRpcCall;
  readonly member: ProgramRpcCall;
  readonly joinKey: string;
}): Promise<{ readonly name: string }> {
  const { text: request } = await newMachine('cluster.group.request', {}) as { readonly text: string };
  const { text: answer, label } = await member('cluster.group.admit', { request, joinKey }) as { readonly text: string; readonly label: string };
  await newMachine('cluster.group.join', { answer, joinKey });
  return { name: label };
}
