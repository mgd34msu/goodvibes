/** The user's machines as a group: what both apps read of it, do in it and say about it. */
import { compareNames, typedSecret } from '@goodvibes/contracts';
import { loadAssistant, loadProjectsEverywhere, wakeMachine } from './assistant.ts';
import { lastUsedText } from './conversation-list.ts';
import { StoppedWaitingError } from './connection-errors.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { isUnknownMethod } from './rpc-error.ts';
import { storeKeys } from './credential-form-save.ts';

export interface GroupMachine {
  readonly id: string;
  readonly name: string;
  readonly isThis: boolean;
  readonly isConnected: boolean;
  /** This machine knows where it is and keeps trying. */
  readonly isTried: boolean;
  /** The user disconnected it here, and it stays so until the user connects it again. */
  readonly isDisconnected: boolean;
  /** The user disconnected this machine on that one, and it stays so until the user connects it there again. */
  readonly isDisconnectedThere: boolean;
}

export interface MachineGroup {
  /** Its name. Missing while this machine is in none. */
  readonly name?: string | undefined;
  /** The name of the group it was in until another machine removed it. */
  readonly removedFrom?: string | undefined;
  /** What this machine is called. */
  readonly machine: string;
  /** This one first, then by name. */
  readonly machines: readonly GroupMachine[];
  readonly reachable: {
    readonly isOn: boolean;
    /** Where the others reach this machine, or would. */
    readonly port: number;
    /** Why they can't although it is on. */
    readonly problem?: string | undefined;
  };
  /** Its GoodVibes, up to 4.4.0, knows neither requests nor answers, and doesn't tell when something about the group changes. */
  readonly isOlder: boolean;
}

/** Where a machine listens for the others when nothing else is set. */
const PORT = 4890;

interface ClusterStatus {
  readonly group: {
    readonly inGroup: boolean;
    readonly nodeId: string;
    readonly label: string;
    readonly groupId: string | null;
    readonly groupName: string | null;
    readonly removedFrom?: string | undefined;
    readonly members: ReadonlyArray<{ readonly nodeId: string; readonly label: string; readonly revoked: boolean }>;
  };
  readonly mesh: {
    readonly connectedPeers: readonly string[];
    // An older service has none of these but the first of them, and says where it listens instead.
    readonly waitingPeers?: readonly string[] | undefined;
    readonly disconnectedPeers?: readonly string[] | undefined;
    readonly disconnectedThere?: readonly string[] | undefined;
    readonly reachable?: MachineGroup['reachable'] | undefined;
    readonly listening?: { readonly host: string; readonly port: number } | null | undefined;
  };
}

/** What an older service listens at, as a newer one says it. */
const reachableAt = ({ listening }: ClusterStatus['mesh']): MachineGroup['reachable'] => (
  { isOn: Boolean(listening && !/^(localhost|127\.|\[?::1)/.test(listening.host)), port: listening?.port ?? PORT }
);

export async function readMachineGroup(call: ProgramRpcCall): Promise<MachineGroup> {
  const { group, mesh } = await call('cluster.status', {}) as ClusterStatus;
  const connected = new Set(mesh.connectedPeers);
  const tried = new Set(mesh.waitingPeers);
  const disconnected = new Set(mesh.disconnectedPeers);
  const disconnectedThere = new Set(mesh.disconnectedThere);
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
      isDisconnected: disconnected.has(nodeId),
      isDisconnectedThere: disconnectedThere.has(nodeId),
    })).sort((one, other) => Number(other.isThis) - Number(one.isThis) || compareNames(one.name, other.name)),
    reachable: mesh.reachable ?? reachableAt(mesh),
    isOlder: mesh.reachable === undefined,
  };
}

/** A machine that takes work, as it stands in the list this one keeps of them. */
export interface WorkingMachine {
  readonly id: string;
  readonly label: string;
  readonly draining: boolean;
  /** How busy it is, in percent. */
  readonly loadScore: number;
  /** Of one that was entered by hand: whether an access token of it is stored here. An older service doesn't say. */
  readonly hasToken?: boolean | undefined;
  /** Of one of the group that isn't connected with this one: whether another one is. An older service doesn't say. */
  readonly isOn?: boolean | undefined;
  /** Of one that is off: when any machine of the group last heard of it. */
  readonly lastOnAt?: number | undefined;
  /** Of one that is off: why it can't be turned on over the network now, and what helps. */
  readonly whyNoWake?: string | undefined;
  /**
   * Of one that is on and whose clock is wrong: by how many milliseconds it is ahead, or behind below 0. `than` names the
   * machine it was compared with when nobody can know which of the two is wrong.
   */
  readonly clockOff?: { readonly by: number; readonly than?: string | undefined } | undefined;
}

export interface Machines {
  readonly group: MachineGroup;
  readonly workers: readonly WorkingMachine[];
  /** By the ID of the machine: what its projects are called, in order. */
  readonly projects: ReadonlyMap<string, readonly string[]>;
  /** The assistant, once it is set up, and the machine it works on. */
  readonly assistant?: { readonly name: string; readonly machineId: string } | undefined;
}

/** Nothing for a service that doesn't know the call, or has that feature switched off. */
const ifKnown = <T>(asked: Promise<T>): Promise<T | undefined> => asked.catch((err: unknown) => {
  if (isUnknownMethod(err)) return undefined;
  throw err;
});

export async function readMachines(call: ProgramRpcCall): Promise<Machines> {
  const [group, { nodes }, known = [], assistant] = await Promise.all([
    readMachineGroup(call),
    call('cluster.listNodes', {}) as Promise<{ readonly nodes: readonly WorkingMachine[] }>,
    ifKnown(loadProjectsEverywhere(call)),
    ifKnown(loadAssistant(call)),
  ]);
  const projects = new Map<string, string[]>();
  for (const { name, machines } of known) {
    for (const { nodeId, unlisted } of machines) if (!unlisted) projects.set(nodeId, [...projects.get(nodeId) ?? [], name]);
  }
  for (const names of projects.values()) names.sort(compareNames);
  return {
    group,
    workers: nodes,
    projects,
    ...(assistant?.chat && assistant.machine ? { assistant: { name: assistant.settings.name, machineId: assistant.machine.nodeId } } : {}),
  };
}

/** Those that stand in the list only because somebody once entered them there. */
export const enteredByHand = ({ group, workers }: Machines): readonly WorkingMachine[] =>
  workers.filter(({ id }) => !group.machines.some((machine) => machine.id === id)).sort((one, other) => compareNames(one.label, other.label));

export const MACHINE_GROUP_MODULE = 'mod-cluster';

/** The group of another machine this app is connected with; `off` when it has groups switched off. */
export async function readGroupOfAnother(call: ProgramRpcCall): Promise<MachineGroup | 'off'> {
  try {
    return await readMachineGroup(call);
  } catch (err) {
    if (isUnknownMethod(err)) return 'off';
    throw err;
  }
}

export const MACHINE_GROUP_WORDS = {
  about: 'Machines in a group share your assistant, your keys and accounts, channels, cards, schedules and never-run rules, and can take work from each other.',
  reachable: 'Reachable for the other machines',
  aboutReachable: 'They connect by themselves then. Of two machines, one that is reachable is enough.',
  port: 'Port',
  create: 'Create a group…',
  groupName: 'Name of the group',
  renameGroup: 'Rename the group…',
  aboutGroupName: 'All machines of the group call it that.',
  newKey: 'New join key…',
  aboutNewKey: 'The machines of the group stay in it. To let another one in you need the new key from then on; the old one no longer works.',
  shownKey: 'This is the join key. You need it to let another machine in. Copy it now, it is not shown again.',
  joinKey: 'Join key of the group',
  letIn: 'Let a machine in…',
  join: 'Join a group…',
  request: 'Request of this machine',
  aboutRequest: 'Copy it, and paste it on a machine of the group.',
  typedRequest: 'Request of the new machine',
  whereRequest: 'Choose "Join a group…" there: in the app under Places, Machines, in the terminal under Your Machines.',
  answer: 'Answer for the new machine',
  typedAnswer: 'Answer from the machine of the group',
  disconnect: 'Disconnect',
  wake: 'Wake',
  waking: 'Waking…',
  connectAgain: 'Connect',
  connect: 'Connect by address…',
  aboutAddress: 'As this machine reaches it: its name or number in your network, or the end of a tunnel.',
  takesWork: 'Takes work from the others',
  rename: 'Rename…',
  aboutName: 'All machines of the group call it that. Leave this empty to call it after its computer again.',
  leave: 'Leave the group…',
  aboutLeaving: 'This machine keeps its chats and settings and no longer gets anything from the group. The others go on without it.',
  remove: 'Remove from the group…',
  enteredByHand: 'Computers that were entered by hand',
  aboutEnteredByHand: 'They aren\'t in your group. One gets work from this machine only with its access token, and only workflow steps.',
  accessToken: 'Access token…',
  enterByHand: 'Enter a computer by hand…',
  itsName: 'What it is called here',
  itsAddress: 'Address of GoodVibes there',
  aboutItsAddress: 'Such as http://10.0.0.10:4878.',
  itsAbilities: 'What it has (optional)',
  aboutItsAbilities: 'Such as gpu, linux. A workflow step that needs one of them can go there.',
} as const;

/** Said beside each field for an access token of another computer. */
export const WHICH_TOKEN_LASTS =
  'The token of a device that is paired there works until you remove the device. The one in daemon.json there works only until GoodVibes is restarted.';

export const ABOUT_ACCESS_TOKEN = `A workflow step needs the token of a device with full rights. ${WHICH_TOKEN_LASTS}`;

/** The characters a group's name may have. */
export const LONGEST_GROUP_NAME = 64;

/** The characters a machine's name may have. */
export const LONGEST_MACHINE_NAME = 64;

export const newNameFor = (machine: string): string => `New name for "${machine}"`;

/** Said on a machine that is in no group, or that another one has removed from its group. */
export const aboutNoGroup = ({ machine, removedFrom }: MachineGroup): string => removedFrom === undefined
  ? `This machine, "${machine}", is in no group yet.`
  : `This machine was removed from the group "${removedFrom}".`;

/** Said in place of letting a machine in and joining a group, on a machine whose GoodVibes can't do that yet. */
export const aboutOlder = ({ machine }: MachineGroup): string =>
  `GoodVibes on this machine, "${machine}", has to be updated before it can let a machine in or join a group.`;

export const aboutOlderNewMachine = (name: string): string => `GoodVibes on "${name}" has to be updated before you can let it in.`;

export const aboutOlderMember = (name: string, group: string): string =>
  `"${name}" is in the group "${group}". GoodVibes there has to be updated before this machine can join through it.`;

export const aboutAnswer = (newMachine: string): string => `Copy it, and paste it on "${newMachine}", with the join key.`;

export const aboutRemovingMachine = (name: string): string =>
  `"${name}" no longer gets anything from the group. To let it in again later, make a new join key first.`;

/** @param now the time on the computer of the service */
export function machineLine(
  { workers }: Machines, { id, isThis, isConnected, isTried, isDisconnected, isDisconnectedThere }: GroupMachine, now: number,
): string {
  if (isThis) return 'this machine';
  if (isDisconnected) return 'disconnected';
  if (isConnected) return 'connected';
  if (isDisconnectedThere) return 'disconnected on that machine';
  const { isOn, lastOnAt } = workers.find((worker) => worker.id === id) ?? {};
  if (isOn) return 'connected with another machine of the group';
  if (lastOnAt !== undefined) return now - lastOnAt < 30_000 ? 'not connected, on until just now' : `not connected, last on ${lastUsedText(lastOnAt, now)}`;
  return isTried ? 'not connected; GoodVibes keeps trying' : 'not connected';
}

const disconnectedOn = (name: string): string => `This machine was disconnected on "${name}". To link the two again, press Connect there.`;

/** Said beside a machine on which the user has disconnected this one. */
export const disconnectedThereLine = ({ name, isDisconnected, isDisconnectedThere }: GroupMachine): string | undefined =>
  (isDisconnectedThere && !isDisconnected ? disconnectedOn(name) : undefined);

/** Said beside the machine the assistant works on. */
export const worksHereLine = ({ assistant }: Machines, { id }: GroupMachine): string | undefined =>
  (assistant?.machineId === id ? `${assistant.name} works here` : undefined);

const MINUTE_MS = 60_000;
const SPANS = [['year', 365.25 * 24 * 60 * MINUTE_MS], ['day', 24 * 60 * MINUTE_MS], ['hour', 60 * MINUTE_MS]] as const;

/** "its clock is 4 minutes behind"; with another machine: "its clock is 3 days ahead of that of Laptop". */
export function clockOffText({ clockOff }: Pick<WorkingMachine, 'clockOff'>): string | undefined {
  if (!clockOff) return undefined;
  const { by, than } = clockOff;
  const away = Math.abs(by);
  const [unit, length] = SPANS.find((span) => away >= 2 * span[1]) ?? ['minute', MINUTE_MS];
  const count = Math.round(away / length);
  return `its clock is ${count} ${unit}${count === 1 ? '' : 's'} ${by < 0 ? 'behind' : 'ahead'}${than === undefined ? '' : `${by < 0 ? '' : ' of'} that of ${than}`}`;
}

/** Said beside a machine whose clock is wrong. */
export function clockOffLine({ workers }: Machines, { id, isThis }: GroupMachine): string | undefined {
  const { clockOff } = workers.find((worker) => worker.id === id) ?? {};
  const text = clockOffText({ clockOff });
  if (!clockOff || text === undefined) return undefined;
  const help = clockOff.than === undefined ? `Set it in the settings of ${isThis ? 'this' : 'that'} computer.` : 'Set the one that is wrong, in the settings of its computer.';
  return `I${text.slice(1)}. ${help}`;
}

/** Whether the machine can be woken, and why not. Undefined for one that is on, and for a service that doesn't know of it. */
export function wakeOf(
  { workers }: Machines, { id, isThis, isConnected, isDisconnected, isDisconnectedThere }: GroupMachine,
): { readonly whyNot?: string | undefined } | undefined {
  // One the user has disconnected may well be on.
  const worker = isThis || isConnected || isDisconnected ? undefined : workers.find((one) => one.id === id);
  if (worker?.isOn !== false || (isDisconnectedThere && worker.whyNoWake !== undefined)) return undefined;
  return { whyNot: worker.whyNoWake };
}

export const projectsOf = ({ projects }: Machines, { id }: GroupMachine): readonly string[] => projects.get(id) ?? [];

/** Said about the machines that no machine of the group can be reached over. An address of theirs is known also when they aren't reachable. */
export function unreachableLine({ group: { machines, reachable }, workers }: Machines): string | undefined {
  const away = machines.filter((machine) => !machine.isThis && !machine.isConnected && !machine.isDisconnected && !machine.isDisconnectedThere
    && !workers.some(({ id, isOn }) => id === machine.id && isOn));
  if (away.length === 0 || (reachable.isOn && reachable.problem)) return undefined;
  const names = away.map(({ name }) => `"${name}"`).join(', ');
  return reachable.isOn
    ? `Nothing comes from ${names}. Either it is off, or it can't reach this machine.`
    : `Nothing comes from ${names}. Either it is off, or neither of the two is reachable for the other: make this machine reachable, or the other one there.`;
}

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

/** The port in what the person typed. */
export function typedPort(text: string): number | undefined {
  const port = /^\d+$/.test(text.trim()) ? Number(text) : 0;
  return port >= 1 && port <= 65_535 ? port : undefined;
}

// What can be done with the group. Each gives the sentence that says what was done.

const ALL_ADDRESSES = '0.0.0.0';

/** Without a join key of the person's own the service makes one. */
export async function createMachineGroup(call: ProgramRpcCall, name: string, ownKey?: string): Promise<{ readonly joinKey: string; readonly said: string }> {
  const { joinKey } = await call('cluster.group.create', { name, ...(ownKey ? { joinKey: ownKey } : {}) }) as { readonly joinKey: string };
  return { joinKey, said: `There is the group "${name}" now, with this machine in it.` };
}

export async function makeNewJoinKey(call: ProgramRpcCall): Promise<{ readonly joinKey: string; readonly said: string }> {
  const { newJoinKey } = await call('cluster.group.rotateKeys', { rotateJoinKey: true }) as { readonly newJoinKey: string };
  return { joinKey: newJoinKey, said: 'The group has a new join key.' };
}

export async function requestToJoin(call: ProgramRpcCall): Promise<string> {
  const { text } = await call('cluster.group.request', {}) as { readonly text: string };
  return text;
}

export async function answerRequest(call: ProgramRpcCall, request: string, joinKey: string): Promise<{ readonly text: string; readonly machine: string; readonly said: string }> {
  // A service up to 4.5.0 doesn't say what the machine is called in the group.
  const { text, label, name = label } = await call('cluster.group.admit', { request, joinKey }) as {
    readonly text: string; readonly label: string; readonly name?: string;
  };
  return { text, machine: name, said: `"${label}" may join now${asIn(label, name)}. Take it the answer.` };
}

/** What is said of a machine that is called otherwise in the group, because another one there has its name. */
const asIn = (name: string, inGroup: string): string => (inGroup === name ? '' : `, as "${inGroup}"`);

export async function joinWithAnswer(call: ProgramRpcCall, answer: string, joinKey: string): Promise<string> {
  await call('cluster.group.join', { answer, joinKey });
  return 'This machine is in the group now.';
}

/**
 * Brings a machine into the group in one go, when the app is connected with it and with a machine of the group. The
 * answer is what it is called there.
 */
async function joinInOneGo(newMachine: ProgramRpcCall, member: ProgramRpcCall, joinKey: string): Promise<string> {
  const { text, machine } = await answerRequest(member, await requestToJoin(newMachine), joinKey);
  await joinWithAnswer(newMachine, text, joinKey);
  return machine;
}

/** Another machine the app is connected with. */
export interface KnownMachine {
  readonly name: string;
  readonly call: ProgramRpcCall;
}

/** Asks another machine. What goes wrong there says which machine that was. */
const askThere = ({ name, call }: KnownMachine): ProgramRpcCall => async (method, params, options) => {
  try {
    return await call(method, params, options);
  } catch (err) {
    if (err instanceof StoppedWaitingError) throw err;
    throw new Error(`"${name}": ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
};

export async function joinGroupOf(call: ProgramRpcCall, member: KnownMachine, group: string, joinKey: string): Promise<string> {
  await joinInOneGo(call, askThere(member), joinKey);
  return `This machine is in the group "${group}" now.`;
}

/** What the group of a machine is known by; undefined while it is in none. */
async function groupIdOf(call: ProgramRpcCall): Promise<string | undefined> {
  const { group } = await call('cluster.status', {}) as ClusterStatus;
  return group.inGroup ? group.groupId ?? undefined : undefined;
}

/** When that fails, the new machine has the feature for groups switched off again if it was off before. */
export async function letMachineIn(call: ProgramRpcCall, newMachine: KnownMachine & { readonly isSwitchedOff: boolean }, joinKey: string): Promise<string> {
  const there = askThere(newMachine);
  const switchGroups = async (enabled: boolean): Promise<void> => {
    if (newMachine.isSwitchedOff) await there('modules.setEnabled', { moduleId: MACHINE_GROUP_MODULE, enabled });
  };
  const group = await groupIdOf(call);
  const isIn = `"${newMachine.name}" is in the group now`;
  await switchGroups(true);
  try {
    const inGroup = await joinInOneGo(there, call, joinKey);
    return `${isIn}${asIn(newMachine.name, inGroup)}.`;
  } catch (err) {
    const failure = err instanceof Error && isUnknownMethod(err.cause) ? new Error(aboutOlderNewMachine(newMachine.name)) : err;
    if (!newMachine.isSwitchedOff) throw failure;
    // It is in the group when only its last answer was lost.
    if (await groupIdOf(there).then((now) => now !== undefined && now === group, () => false)) return `${isIn}.`;
    try {
      await switchGroups(false);
    } catch {
      const why = failure instanceof Error ? failure.message : String(failure);
      throw new Error(`${why.replace(/\.$/, '')}. Working with a group of your machines stays switched on there.`);
    }
    throw failure;
  }
}

/** Without an address wherever it can be reached. */
export async function connectMachine(call: ProgramRpcCall, { id, name }: GroupMachine, address?: string): Promise<string> {
  const where = address === undefined ? {} : { url: machineAddress(address) };
  const { connected, isDisconnectedThere } = await call('cluster.mesh.connectPeer', { peerId: id, ...where }) as {
    readonly connected: boolean; readonly isDisconnectedThere?: boolean;
  };
  if (isDisconnectedThere) throw new Error(disconnectedOn(name));
  return connected ? `"${name}" is connected.` : `GoodVibes connects "${name}" again as soon as one of the two reaches the other.`;
}

/** Answers when the machine is there, or when it is clear that it doesn't come. That can take minutes. */
export async function turnOnMachine(call: ProgramRpcCall, { id, name }: GroupMachine): Promise<string> {
  const answer = await wakeMachine(call, id);
  if (answer.is === 'on') return `"${name}" is on.`;
  throw new Error(answer.is === 'unreachable'
    ? answer.why
    : `The signal went to "${name}" again and again, and GoodVibes there has not answered. Look whether the computer has power, waits for you to sign in, or has Wake-on-LAN switched off in its BIOS.`);
}

export async function disconnectMachine(call: ProgramRpcCall, { id, name }: GroupMachine): Promise<string> {
  await call('cluster.mesh.disconnectPeer', { peerId: id });
  return `"${name}" is disconnected.`;
}

/** Without a name it is called after its computer again. */
export async function renameMachine(call: ProgramRpcCall, { id, name }: GroupMachine, typed: string): Promise<string> {
  const { name: now } = await call('cluster.group.renameMachine', { id, name: typed.trim() }) as { readonly name: string };
  return saidOfNewName(name, now);
}

export async function renameMachineGroup(call: ProgramRpcCall, before: string, typed: string): Promise<string> {
  const name = typed.trim();
  if (!name) throw new Error('Enter a name for the group.');
  await call('cluster.group.rename', { name });
  return saidOfNewName(before, name);
}

export const saidOfNewName = (before: string, now: string): string =>
  (now === before ? `It is still called "${before}".` : `"${before}" is called "${now}" now.`);

export async function changeTakesWork(call: ProgramRpcCall, { id, draining }: WorkingMachine, name: string): Promise<string> {
  await call('cluster.setDraining', { id, draining: !draining });
  return draining ? `"${name}" takes work again.` : `"${name}" takes no new work.`;
}

export async function removeMachine(call: ProgramRpcCall, { id, name }: GroupMachine): Promise<string> {
  const { ok, reason } = await call('cluster.group.forget', { targetNodeId: id }) as { readonly ok: boolean; readonly reason?: string };
  if (!ok) throw new Error(reason ?? `"${name}" could not be removed.`);
  return `"${name}" is no longer in the group.`;
}

/** What the person typed about a computer that isn't in the group. */
export interface TypedComputer {
  readonly name: string;
  readonly address: string;
  /** With commas between them. */
  readonly abilities: string;
}

export async function enterByHand(call: ProgramRpcCall, { name, address, abilities }: TypedComputer): Promise<string> {
  const { label } = await call('cluster.registerNode', {
    label: name.trim(),
    endpoint: /^[a-z][a-z\d+.-]*:\/\//i.test(address.trim()) ? address : `http://${address.trim()}`,
    capabilities: abilities.split(',').map((ability) => ability.trim()).filter(Boolean),
  }) as WorkingMachine;
  return `"${label}" is in the list. It gets workflow steps once its access token is stored.`;
}

export const tokenFieldOf = ({ label }: WorkingMachine): string => `Access token of "${label}"`;

export const tokenLine = ({ hasToken }: Pick<WorkingMachine, 'hasToken'>): string | undefined =>
  (hasToken === undefined ? undefined : hasToken ? 'gets workflow steps' : 'gets no work');

export async function storeAccessToken(call: ProgramRpcCall, { id, label }: WorkingMachine, token: string): Promise<string> {
  const note = await storeKeys(call, { [`cluster.worker.${id}`]: typedSecret(token) });
  return note ?? `The access token of "${label}" is stored.`;
}

export async function removeEnteredByHand(call: ProgramRpcCall, { id, label }: WorkingMachine): Promise<string> {
  await call('cluster.removeNode', { id });
  return `"${label}" is no longer in the list.`;
}

export async function letOthersReach(call: ProgramRpcCall, port: number): Promise<string> {
  await call('cluster.mesh.listen', { host: ALL_ADDRESSES, port });
  return `The other machines can reach this one now, at port ${port}.`;
}

export async function stopBeingReachable(call: ProgramRpcCall): Promise<string> {
  await call('cluster.mesh.stop', {});
  return 'The other machines can no longer connect to this one.';
}

export async function leaveMachineGroup(call: ProgramRpcCall): Promise<string> {
  await call('cluster.group.leave', {});
  return 'This machine is in no group any more.';
}
