/** Rooms, conversations that several agents are asked from: how the apps read and change them, and what they say about it. */
import { DRIVER_IDS, notAskedByReason, type DriverId, type NotAsked, type ProjectRecord, type RoomMessage, type RoomParticipant, type RoomRecord } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';

export const ABOUT_ROOMS = 'In a room you ask several agents in one conversation: write @ and the name of the one that should answer. Each answers in a chat of its own.';

export const ROOM_NAME_CHARS = 256;
const MESSAGES_AT_ONCE = 50;

/** A room with some of its messages. */
export interface RoomPage {
  readonly room: RoomRecord;
  /** The chat an agent answers in, by who it is in the room. */
  readonly agentChats: Readonly<Record<string, string>>;
  /** Oldest first. */
  readonly messages: readonly RoomMessage[];
  readonly hasOlder: boolean;
}

/** Some of the rooms, the one that changed last first, and how many there are in all. */
export async function loadRooms(
  call: ProgramRpcCall,
  { limit, offset }: { readonly limit: number; readonly offset: number },
): Promise<{ readonly items: readonly RoomRecord[]; readonly total: number }> {
  const { rooms, total } = await call('rooms.list', { limit, offset }) as { readonly rooms: readonly RoomRecord[]; readonly total: number };
  return { items: rooms, total };
}

/** Asks for a room with its newest messages, or with those before one of them. The answer is a `RoomPage`. */
export const askForRoom = (roomId: string, before?: RoomMessage): readonly [method: string, params: Record<string, unknown>] =>
  ['rooms.get', { roomId, limit: MESSAGES_AT_ONCE, ...(before ? { beforeMessageId: before.id } : {}) }];

export const loadRoom = async (call: ProgramRpcCall, roomId: string, before?: RoomMessage): Promise<RoomPage> =>
  await call(...askForRoom(roomId, before)) as RoomPage;

/** The newest messages, with the older ones that are shown already when nothing is missing between them. */
export function withNewest(before: RoomPage | undefined, now: RoomPage): RoomPage {
  const [first] = now.messages;
  const at = before && first ? before.messages.findIndex(({ id }) => id === first.id) : -1;
  return before && at > 0 ? { ...now, messages: [...before.messages.slice(0, at), ...now.messages], hasOlder: before.hasOlder } : now;
}

/** With the messages that came before `oldest`, unless the page begins with another one by now. */
export const withOlder = (page: RoomPage, oldest: RoomMessage, { messages, hasOlder }: RoomPage): RoomPage =>
  (page.messages[0]?.id === oldest.id ? { ...page, messages: [...messages, ...page.messages], hasOlder } : page);

export const agentsIn = ({ participants }: RoomRecord): readonly RoomParticipant[] => participants.filter(({ kind }) => kind === 'agent');

/** Whether the person has not left it. */
export const isInRoom = ({ participants }: RoomRecord): boolean => participants.some(({ kind }) => kind !== 'agent');

/** The programs whose agents are not in the room. A second agent of the same program would take the place of the first. */
export function programsToAdd(room: RoomRecord): readonly DriverId[] {
  const agents = agentsIn(room);
  return DRIVER_IDS.filter((id) => !agents.some(({ driverId }) => driverId === id));
}

/** Says where the agents of a room work, when that project is known here. */
export function agentsWorkIn(projects: readonly ProjectRecord[], projectId: string | undefined): string | undefined {
  const project = projects.find(({ id }) => id === projectId);
  return project && `Its agents work in the project ${project.name}.`;
}

/** Makes a room whose agents work in this project. */
export async function createRoom(call: ProgramRpcCall, title: string, projectId: string | undefined): Promise<RoomRecord> {
  return (await call('rooms.create', { title: title.trim(), ...(projectId ? { projectId } : {}) }) as { readonly room: RoomRecord }).room;
}

export const roomIsMade = ({ title }: RoomRecord): string => `The room "${title}" is there. Now add an agent.`;

/** What can be changed about who is in a room. Each gives a sentence that says what was done. */
export async function addAgentTo(call: ProgramRpcCall, roomId: string, driverId: DriverId, name: string): Promise<string> {
  await call('rooms.addAgent', { roomId, driverId });
  return `${name} is in this room now.`;
}

export async function takeAgentOut(call: ProgramRpcCall, roomId: string, { id, displayName }: RoomParticipant): Promise<string> {
  await call('rooms.removeAgent', { roomId, participantId: id });
  return `${displayName} is no longer in this room. Its chat stays.`;
}

export async function leaveRoom(call: ProgramRpcCall, roomId: string): Promise<string> {
  await call('rooms.leave', { roomId });
  return 'You left the room. It stays in the list.';
}

export async function joinRoom(call: ProgramRpcCall, roomId: string): Promise<string> {
  await call('rooms.join', { roomId });
  return 'You are in the room.';
}

/** Writes a message in a room and says which agents answer it. `isPartly`: not every one that was mentioned got it, and why is said too. */
export async function writeInRoom(call: ProgramRpcCall, room: RoomRecord, text: string): Promise<{ readonly said: string; readonly isPartly: boolean }> {
  const { triggeredAgents, notAsked } = await call('rooms.postMessage', { roomId: room.id, content: text.trim() }) as {
    readonly triggeredAgents: ReadonlyArray<{ readonly agentId: string }>;
    readonly notAsked: readonly NotAsked[];
  };
  const agents = agentsIn(room);
  const names = triggeredAgents.map(({ agentId }) => agents.find(({ id }) => id === agentId)?.displayName ?? 'an agent');
  const said = names.length > 0
    ? `Sent. ${names.join(', ')} ${names.length === 1 ? 'answers in its own chat' : 'answer in their own chats'}.`
    : agents.length > 0 && notAsked.length === 0 ? 'Written down. No agent was asked: write @ and its name for that.' : 'Written down.';
  return {
    said: [said, ...notAskedByReason(notAsked).map(({ who, reason }) => `${who} did not get the message: ${reason}`)].join(' '),
    isPartly: notAsked.length > 0,
  };
}
