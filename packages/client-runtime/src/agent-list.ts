/** The agents at work and the machines they can work on, as every app lists them. */
import { compareNames, type FleetNodeRecord } from '@goodvibes/contracts';
import type { ListedAgentModel } from '@goodvibes/contracts/agent-models';
import { agentRowId, isAtWork } from '@goodvibes/contracts/fleet-rows';
import { acpSelection, type DriverId } from '@goodvibes/contracts/programs';
import type { GoodVibesClient } from './client.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { isNotInstalled, nameOfProgram, notInstalled } from './program-state.ts';
import { isRefused, isUnknownMethod, newIdempotencyKey } from './rpc-error.ts';
import { unrefTimer } from './runtime-helpers.ts';
import { fleetNodeStatus } from './session-status-text.ts';
import { getOwn, type ClientRuntimeState } from './state-reducer.ts';
import { AGENT_WORDS } from './agent-status-text.ts';

/** How far agents of agents are moved in at most. */
const DEEPEST = 4;

/** What a list shows besides the agents at work. */
export interface AlsoShown {
  readonly ended: boolean;
  readonly services: boolean;
}

export const listedAgents = (fleet: readonly FleetNodeRecord[], { ended, services }: AlsoShown): readonly FleetNodeRecord[] =>
  fleet.filter((node) => (node.isBackgroundService ? services : ended || isAtWork(node)));

export const endedAgents = (fleet: readonly FleetNodeRecord[]): number =>
  fleet.filter((node) => !node.isBackgroundService && !isAtWork(node)).length;

/** Every agent after the one that started it. */
export function agentsInOrder(nodes: readonly FleetNodeRecord[]): ReadonlyArray<{ readonly node: FleetNodeRecord; readonly depth: number }> {
  // Who started an agent is named by either row of its chat, and only one of them is listed.
  const rowOf = new Map<string, string>();
  for (const { id, sessionId } of nodes) {
    for (const name of sessionId === undefined ? [id] : [id, `session:${sessionId}`, agentRowId(sessionId)]) rowOf.set(name, id);
  }
  const startedBy = new Map<string | undefined, FleetNodeRecord[]>();
  for (const node of nodes) {
    const by = node.parentId === undefined ? undefined : rowOf.get(node.parentId);
    startedBy.set(by, [...(startedBy.get(by) ?? []), node]);
  }
  const ordered: Array<{ readonly node: FleetNodeRecord; readonly depth: number }> = [];
  const list = (by: string | undefined, depth: number): void => {
    for (const node of startedBy.get(by) ?? []) {
      ordered.push({ node, depth: Math.min(depth, DEEPEST) });
      list(node.id, depth + 1);
    }
  };
  list(undefined, 0);
  return ordered;
}

/** Whether the messages that wait in a chat go out only once it is resumed. */
export function waitsWhilePaused(state: ClientRuntimeState, sessionId: string): boolean {
  if (!getOwn(state.queuedBySession, sessionId)?.length) return false;
  // One on another machine can wait for that machine as well.
  return state.fleet.some((node) => node.sessionId === sessionId && !node.hostNodeId && fleetNodeStatus(state, node) === 'paused');
}

/** A program started elsewhere is only watched: nothing here can pause or stop it. */
export const isOnlyWatched = ({ id, kind }: FleetNodeRecord): boolean => id.startsWith('obs_') && kind === 'external-harness';

/** The agents of GoodVibes itself that work now, for a number that is always shown. What was started elsewhere is only known while a list is open. */
export const runningAgents = (fleet: readonly FleetNodeRecord[]): readonly FleetNodeRecord[] =>
  fleet.filter((node) => !node.isBackgroundService && node.status === 'running' && !isOnlyWatched(node));

/** So long GoodVibes looks for what was started elsewhere before it is asked again. */
const WATCH_MS = 8_000;
/** It is not asked more often than this, also when it can't answer. */
const BETWEEN_MS = 2_000;

/**
 * Has GoodVibes look for the agent programs that run on its computer without it, for as long as an app shows its agents.
 * Each that begins or ends comes as an event. Returns what ends that.
 */
export function watchOutsideAgents(client: Pick<GoodVibesClient, 'call'>): () => void {
  const end = new AbortController();
  const { signal } = end;
  const watch = async (): Promise<void> => {
    while (!signal.aborted) {
      const next = performance.now() + BETWEEN_MS;
      try {
        const { isWatched } = await client.call<{ readonly isWatched: boolean }>('fleet.watch', { waitMs: WATCH_MS }, { isRepeatable: true, isShown: true, signal });
        if (!isWatched) return;
      } catch (err) {
        // An older GoodVibes looks for them when the list is asked for.
        if (isUnknownMethod(err) || isRefused(err, 'FORBIDDEN')) return;
      }
      const early = next - performance.now();
      if (early > 0 && !signal.aborted) await new Promise((resolve) => { unrefTimer(setTimeout(resolve, early)); });
    }
  };
  void watch();
  return () => end.abort();
}

/** The list for a command that shows it once, with the agent programs that run without GoodVibes. */
export async function agentsNow(
  client: Pick<GoodVibesClient, 'call' | 'getState'>,
  wanted: { readonly includeBackground?: boolean; readonly includeResting?: boolean } = {},
): Promise<readonly FleetNodeRecord[]> {
  // An older GoodVibes looks for them when the list is asked for. A connection that may not do everything isn't told of them.
  if (client.getState().rights === undefined) await client.call('fleet.watch', {}, { isRepeatable: true, isShown: true }).catch(() => undefined);
  const { nodes } = await client.call<{ readonly nodes: readonly FleetNodeRecord[] }>('fleet.list', wanted);
  return nodes;
}

const CONTROLS = {
  pause: { method: 'fleet.pause', notDone: 'could not be paused' },
  resume: { method: 'fleet.resume', notDone: 'could not be resumed' },
  stop: { method: 'fleet.stop', notDone: 'could not be stopped' },
} as const;

/** Pauses an agent, lets it go on or stops it. */
export async function controlAgent(call: ProgramRpcCall, what: keyof typeof CONTROLS, { id, label }: Pick<FleetNodeRecord, 'id' | 'label'>): Promise<void> {
  const { method, notDone } = CONTROLS[what];
  const { ok } = await call(method, { nodeId: id }) as { readonly ok: boolean };
  if (!ok) throw new Error(`"${label}" ${notDone}. It may have ended already.`);
}

/** Tells an agent something in the middle of its work. */
export async function tellAgent(call: ProgramRpcCall, { id, label, sessionId, hostNodeId }: FleetNodeRecord, text: string): Promise<void> {
  const idempotencyKey = newIdempotencyKey();
  if (hostNodeId === undefined && sessionId !== undefined) {
    await call('turn.steer', { sessionId, content: text }, { idempotencyKey });
    return;
  }
  const { ok } = await call('fleet.steer', { nodeId: id, message: text }, { idempotencyKey }) as { readonly ok: boolean };
  if (!ok) throw new Error(`This did not reach "${label}". It may have ended already.`);
}

/** What `cluster.listNodes` says of the user's machines. */
export interface ListedMachines {
  readonly nodes?: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly online: boolean;
    readonly powerState?: string;
    readonly draining: boolean;
    /** Only said of the machines of the group. */
    readonly isConnected?: boolean;
  }>;
  readonly thisId?: string;
}

export interface OtherMachine {
  readonly id: string;
  readonly name: string;
  /** Why nothing can be given to it now. */
  readonly state?: string | undefined;
}

/** In the order in which the service looks when it gives a reason (`whyNotFree`). */
function stateOf({ online, powerState, draining, isConnected }: NonNullable<ListedMachines['nodes']>[number]): string | undefined {
  if (isConnected === false) return 'not connected';
  if (!online || powerState === 'sleeping') return 'off or asleep';
  return draining || powerState === 'battery-blocked' ? 'takes no new work' : undefined;
}

export const otherMachinesOf = ({ nodes = [], thisId }: ListedMachines): readonly OtherMachine[] => nodes
  .filter(({ id }) => id !== thisId)
  .map((node) => ({ id: node.id, name: node.label, state: stateOf(node) }))
  .sort((a, b) => compareNames(a.name, b.name));

/** What stands at the models for agents in the settings, in every app. */
export const AGENT_MODEL_WORDS = {
  title: 'Models for agents',
  about: 'Agents can have other models than the chat that starts them. The chat chooses among these by what you write about each, or takes the one you name in it. An agent that nothing is chosen for gets the first.',
  none: 'None are chosen. Agents begin like new chats.',
  note: "What it's good for, such as design",
  notHere: "can't be used on this computer",
  usual: 'Default model',
} as const;

/** What one of them is called, without its program. */
export const agentModelName = ({ driverId, model, name }: ListedAgentModel): string =>
  name ?? (driverId === 'acp' ? acpSelection(model).model : model) ?? AGENT_MODEL_WORDS.usual;

export async function readAgentModels(call: ProgramRpcCall): Promise<readonly ListedAgentModel[]> {
  try {
    return (await call('agents.models', {}) as { readonly models: readonly ListedAgentModel[] }).models;
  } catch (err) {
    // A connection that may not do everything isn't told of them.
    if (isUnknownMethod(err) || isRefused(err, 'FORBIDDEN')) return [];
    throw err;
  }
}

/** What an agent is, for its row in a list: its kind, its program and its model. */
export function aboutAgent({ sessions }: Pick<ClientRuntimeState, 'sessions'>, { kind, driverId, sessionId }: FleetNodeRecord): string {
  const model = sessionId === undefined ? undefined : sessions.find(({ id }) => id === sessionId)?.model;
  return [AGENT_WORDS[kind], driverId && nameOfProgram(driverId), acpSelection(model).model ?? model].filter(Boolean).join(' · ');
}

/** What a form for a new agent holds of program and model before anything is chosen, or once another program is. */
export function modelOfNewAgent(models: readonly ListedAgentModel[], usual: DriverId, chosen?: DriverId): Pick<NewAgent, 'driverId' | 'model'> {
  const first = models.find(({ driverId, canBeUsed }) => canBeUsed && (chosen === undefined || driverId === chosen));
  return first ? { driverId: first.driverId, model: first.model } : { driverId: chosen ?? usual };
}

export interface NewAgent {
  readonly title: string;
  readonly task: string;
  readonly driverId: DriverId;
  /** Missing for the one that new chats with the program have. */
  readonly model?: string | undefined;
  /** Empty for no particular one. */
  readonly machineId: string;
  /** What its machine needs, divided by commas. */
  readonly needs: string;
  /** Whether it runs here when no such machine is free. */
  readonly canRunHere: boolean;
}

export const NEW_AGENT: NewAgent = { title: '', task: '', driverId: 'native', machineId: '', needs: '', canRunHere: true };

const needsOf = ({ needs }: NewAgent): string[] => needs.split(',').map((need) => need.trim()).filter((need) => need !== '');

/** Whether it matters where it runs. */
export const isPlaced = (agent: NewAgent): boolean => agent.machineId !== '' || needsOf(agent).length > 0;

/**
 * Starts an agent beside a chat. Gives the service's reason when it runs here although another machine was wanted.
 * Without other machines nothing is said of them.
 */
export async function startAgent(
  client: Pick<GoodVibesClient, 'call' | 'getState' | 'refreshDrivers'>,
  agent: NewAgent,
  chat: { readonly projectId: string; readonly sessionId?: string | null | undefined },
  hasMachines: boolean,
): Promise<string | undefined> {
  const { driverId, model, machineId } = agent;
  const mayWorkElsewhere = hasMachines && isPlaced(agent);
  const isMissing = (): boolean => isNotInstalled(client.getState().drivers, driverId);
  // It can have been installed since the service last looked.
  if (isMissing()) await client.refreshDrivers();
  if (isMissing() && !mayWorkElsewhere) throw new Error(notInstalled(driverId));
  const needs = needsOf(agent);
  const { whyHere } = await client.call<{ readonly whyHere?: string }>('delegate.spawn', {
    projectId: chat.projectId,
    // From a chat on another computer it starts by itself here.
    ...(chat.sessionId && !client.getState().sessions.some(({ id, machine }) => id === chat.sessionId && machine) ? { parentSessionId: chat.sessionId } : {}),
    title: agent.title.trim(),
    prompt: agent.task.trim(),
    driverId,
    ...(model === undefined ? {} : { model }),
    ...(mayWorkElsewhere ? {
      placement: {
        ...(machineId ? { nodeId: machineId } : {}),
        ...(needs.length > 0 ? { requiredCapabilities: needs } : {}),
        fallbackLocal: agent.canRunHere && !isMissing(),
      },
    } : {}),
  });
  return whyHere;
}
