import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import type { KnownProject } from '@goodvibes/contracts';
import { Assistant, AssistantStore, type AssistantHost } from '@goodvibes/mod-assistant';
import { AssistantHandoff } from './assistant-handoff.ts';
import type { DelegateRequest } from './turn-pipeline.ts';

const HERE = 'laptop';
const AWAY = 'desktop';
const work = { parentSessionId: 'assistant', folder: '/assistant', title: 'Fence', prompt: 'Build it' };

/** A project on one machine, as the user's machines know it. */
const project = (name: string, nodeId: string, key = name): KnownProject => (
  { key, name, machines: [{ nodeId, name: nodeId, isThisOne: nodeId === HERE, isOn: nodeId === HERE, projectId: `${key} on ${nodeId}` }] });

function service(projects: readonly KnownProject[]) {
  const db = new Database(':memory:');
  const sessions = new Map<string, { readonly projectId: string }>([['assistant', { projectId: 'assistant' }]]);
  const begun: DelegateRequest[] = [];
  const now = { isAwayOn: false, endsWithNext: false };
  const machines = {
    isHere: () => true, isSure: () => true, isSaidHere: () => true, isUpToDate: () => true, onMove: () => () => {}, onMachineBack: () => () => {}, hearOthers: async () => {}, isHandedOffAgain: () => false, where: () => undefined, cutOffFrom: () => undefined,
    chosenHere: () => ({}), keepChosen: <T,>(wanted: T) => wanted, projects: async () => projects, wake: async () => ({ is: 'unreachable', why: 'Nobody near it is on.' }),
  };
  const daemon = {
    sink: { getSession: (id: string) => sessions.get(id), getProject: (id: string) => ({ id, assistant: id === 'assistant' }), isClosed: () => false },
    engine: { userSessionOf: (id: string) => id },
    live: {
      daemonStopped: false,
      clusterService: {
        group: { nodeId: HERE },
        isPeerReachableOnMesh: () => now.isAwayOn, lookForPeer: async () => {}, coordinator: { listNodes: () => [] },
      },
    },
    exposure: { inherit: () => {} },
    policy: { taintLedger: { inherit: () => {} } },
    assistantMachines: machines,
    projectStands: { standOf: async () => undefined, missingOn: async () => [] },
  } as unknown as ConstructorParameters<typeof AssistantHandoff>[0];
  const start = () => {
    const host = {
      machines, timeZone: () => 'UTC', judgmentPort: () => undefined,
      openChat: () => ({ sessionId: 'assistant', projectId: 'assistant' }), isThere: () => true, tell: async () => false,
      lastShown: () => undefined, unreadSince: () => 0, atWork: () => [], storeWhenPossible: (store: () => void) => store(), changed: () => {}, leftSince: () => [], beginWaiting: () => handoff.beginWaiting(),
    } as Partial<Record<keyof AssistantHost, unknown>> as AssistantHost;
    const assistant = new Assistant(new AssistantStore(db, HERE), host);
    const handoff = new AssistantHandoff(daemon, assistant, async (request) => {
      begun.push(request);
      const sessionId = request.session?.id ?? `agent ${begun.length}`;
      sessions.set(sessionId, { projectId: request.projectId ?? 'none' });
      if (now.endsWithNext) {
        now.endsWithNext = false;
        assistant.dispose();
        handoff.dispose();
        throw new Error('GoodVibes has ended');
      }
      request.onSessionCreated?.(sessionId);
      return { sessionId, status: 'running', summary: 'It has begun.' };
    }, () => 'UTC');
    assistant.start({ briefingTime: null });
    assistant.begin();
    return { assistant, handoff };
  };
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 200; i += 1) await Promise.resolve();
  };
  return { begun, now, start, settled };
}

test('work begins in the project the user names, and nowhere when no project or more than one has that name', async () => {
  const { begun, start } = service([project('Shop', HERE), project('Shed', HERE), project('Notes', HERE, 'notes 1'), project('Notes', HERE, 'notes 2')]);
  const { assistant, handoff } = start();
  await handoff.handOff({ ...work, project: 'shop' });
  expect(begun.map(({ projectId }) => projectId)).toEqual([`Shop on ${HERE}`]);
  await expect(handoff.handOff({ ...work, project: 'Sheds' })).rejects.toThrow('They have "Shop", "Shed"');
  await expect(handoff.handOff({ ...work, project: 'Notes' })).rejects.toThrow('notes 1 (on laptop), notes 2 (on laptop)');
  await handoff.handOff({ ...work, project: 'notes 2' });
  expect(begun.map(({ projectId }) => projectId)).toEqual([`Shop on ${HERE}`, `notes 2 on ${HERE}`]);
  assistant.dispose();
  handoff.dispose();
});

test('work for a machine that is off waits on the list and begins there once, also when GoodVibes ends as it begins', async () => {
  const { begun, now, start, settled } = service([project('Shop', AWAY)]);
  let { assistant, handoff } = start();
  const given = await handoff.handOff({ ...work, project: 'Shop' });
  expect('notYet' in given && given.notYet).toContain('"Shop" is only on desktop.');
  await settled();
  expect(begun).toHaveLength(0);
  expect(assistant.openItems().map(({ title, state, machine }) => [title, state, machine?.nodeId])).toEqual([['Fence', 'waiting', AWAY]]);

  now.isAwayOn = true;
  now.endsWithNext = true;
  assistant.goOn();
  await settled();
  expect(begun.map(({ projectIdThere, targetNodeId, prompt }) => [projectIdThere, targetNodeId, prompt])).toEqual([[`Shop on ${AWAY}`, AWAY, 'Build it']]);

  for (let n = 0; n < 2; n += 1) {
    ({ assistant, handoff } = start());
    await settled();
    expect(begun).toHaveLength(1);
    expect(assistant.openItems().map(({ state, agentSessionId }) => [state, agentSessionId])).toEqual([['working', begun[0]!.session!.id]]);
    assistant.dispose();
    handoff.dispose();
  }
});
