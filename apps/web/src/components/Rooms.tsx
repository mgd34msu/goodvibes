/** Rooms: one conversation that several agents are asked from, each with its name. */
import { useEffect, useState } from 'react';
import { MessageSquare, Plus, Users } from 'lucide-react';
import { nameOfProgram, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import { DRIVER_IDS, notAskedByReason, type DriverId, type NotAsked, type RoomMessage, type RoomRecord } from '@goodvibes/contracts';
import { usePlaceState } from '../lib/page-place.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { isRead, useListReading, useReadings, type WhyRead } from '../lib/readings.ts';
import { useAct } from '../lib/use-act.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { ListEnd } from './ListEnd.tsx';
import { LongText } from './LongText.tsx';
import { ReadingLine } from './ReadingLine.tsx';
import { Tab } from './Tab.tsx';

interface RoomPage {
  readonly room: RoomRecord;
  /** The chat an agent answers in, by who it is in the room. */
  readonly agentChats: Readonly<Record<string, string>>;
  /** Oldest first. */
  readonly messages: readonly RoomMessage[];
  readonly hasOlder: boolean;
}

interface RoomsProps {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Counts up with everything that happens in a room. */
  readonly changes: number | undefined;
  readonly onSelectSession?: ((sessionId: string) => void) | undefined;
  readonly onNotify: Notify;
}

const MESSAGES_AT_ONCE = 50;
const SHOWN_CHARS = 1_200;
/** Of the field for a message, before it scrolls. */
const MOST_ROWS = 8;

const SMALL = { fontSize: 12 } as const;

const timeOf = (at: number): string => new Date(at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });

/** The newest messages, with the older ones that are shown already when nothing is missing between them. */
function withOlder(before: RoomPage | undefined, now: RoomPage): RoomPage {
  const [first] = now.messages;
  const at = before && first ? before.messages.findIndex(({ id }) => id === first.id) : -1;
  return before && at > 0 ? { ...now, messages: [...before.messages.slice(0, at), ...now.messages], hasOlder: before.hasOlder } : now;
}

export function Rooms(props: RoomsProps) {
  const { client, call, isConnected, changes, onNotify } = props;
  const [chosenId, setChosenId] = usePlaceState<string | undefined>('rooms.chosen', undefined);
  const [title, setTitle] = useState('');
  const { list, reading, load } = useListReading<RoomRecord>(client, isConnected, changes, async (from, { limit, offset }) => {
    const { rooms, total } = await from('rooms.list', { limit, offset }) as { readonly rooms: readonly RoomRecord[]; readonly total: number };
    return { items: rooms, total };
  });
  const { act, isBusy } = useAct(client, onNotify, () => {
    setChosenId(undefined);
    setTitle('');
  });
  const firstId = list.items[0]?.id;
  const shownId = chosenId ?? firstId;
  // The first one is another one as soon as something is said there. Somebody can be typing here then.
  useEffect(() => {
    if (chosenId === undefined && firstId !== undefined) setChosenId(firstId);
  }, [chosenId, firstId]);

  const create = async (): Promise<void> => {
    const emptied = emptiedSince();
    const isMade = await act(async () => {
      const { room } = await call('rooms.create', { title: title.trim() }) as { readonly room: RoomRecord };
      setChosenId(room.id);
      return `The room "${room.title}" is there. Now add an agent.`;
    });
    if (isMade) setTitle(emptied(title));
  };

  return (
    <div className="gv-dest-stack" data-testid="rooms">
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong className="gv-row"><Users size={13} /> Rooms{list.total > 0 ? ` (${list.total})` : ''}</strong>
        <div className="gv-muted" style={SMALL}>
          In a room you ask several agents in one conversation: write @ and the name of the one that should answer. Each answers in a chat of its own.
        </div>
        <ReadingLine reading={reading} what="The rooms" onLoad={() => void load()} />
        {isRead(reading) && list.total === 0 && <div className="gv-muted" style={SMALL}>There is no room yet.</div>}
        {list.items.length > 0 && (
          <div className="gv-long-list" style={{ maxHeight: 180, gap: 4 }}>
            {list.items.map((room) => (
              <button
                key={room.id}
                type="button"
                className="gv-nav-item"
                data-row={room.id}
                aria-current={room.id === shownId ? 'page' : undefined}
                onClick={() => setChosenId(room.id)}
              >
                <span style={{ flex: 1, minWidth: 0 }}>{room.title}</span>
                <span className="gv-muted" style={SMALL}>{timeOf(room.updatedAt)}</span>
              </button>
            ))}
            <ListEnd shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
          </div>
        )}
        <form className="gv-row-wrap" onSubmit={(event) => { event.preventDefault(); void create(); }}>
          <input
            className="gv-input"
            style={{ flex: '1 1 160px', minWidth: 0 }}
            aria-label="Name of a new room"
            placeholder="Name of a new room"
            maxLength={256}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isBusy || !isConnected || !title.trim()}>
            <Plus size={12} /> Add the room
          </button>
        </form>
      </div>
      {[...new Set([...list.items.map(({ id }) => id), ...(shownId === undefined ? [] : [shownId])])].map((id) => (
        <Tab key={id} id={id} shown={shownId}><Room {...props} roomId={id} /></Tab>
      ))}
    </div>
  );
}

function Room({ client, call, isConnected, changes, onSelectSession, onNotify, roomId }: RoomsProps & { readonly roomId: string }) {
  const [page, setPage] = useState<RoomPage>();
  const [text, setText] = useState('');
  const [newAgent, setNewAgent] = usePlaceState<DriverId | undefined>(`typed.rooms.agent ${roomId}`, undefined);
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;

  const load = (why?: WhyRead): Promise<void> => read<RoomPage>(
    'room', 'rooms.get', { roomId, limit: MESSAGES_AT_ONCE }, (now) => setPage((before) => withOlder(before, now)), why,
  );
  const loadOlder = (why?: WhyRead): void => {
    const [oldest] = page?.messages ?? [];
    if (!oldest) return;
    void read<RoomPage>('older', 'rooms.get', { roomId, limit: MESSAGES_AT_ONCE, beforeMessageId: oldest.id }, ({ messages, hasOlder }) => {
      setPage((before) => (before?.messages[0]?.id === oldest.id ? { ...before, messages: [...messages, ...before.messages], hasOlder } : before));
    }, why);
  };
  useEffect(() => {
    if (isConnected) void load();
  }, [client, isConnected, changes]);

  const { room, agentChats = {}, messages = [], hasOlder = false } = page ?? {};
  const agents = room?.participants.filter(({ kind }) => kind === 'agent') ?? [];
  const isInIt = room?.participants.some(({ kind }) => kind !== 'agent') === true;
  // A second one of the same program would take the place of the first.
  const programs = DRIVER_IDS.filter((id) => !agents.some(({ driverId }) => driverId === id));
  const program = programs.find((id) => id === newAgent) ?? programs[0];

  const change = (method: string, params: Readonly<Record<string, unknown>>, said: string): Promise<boolean> => act(async () => {
    await call(method, { roomId, ...params });
    void load();
    return said;
  });
  const post = async (): Promise<void> => {
    const emptied = emptiedSince();
    const isPosted = await act(async () => {
      const { triggeredAgents, notAsked } = await call('rooms.postMessage', { roomId, content: text.trim() }) as {
        readonly triggeredAgents: ReadonlyArray<{ readonly agentId: string }>;
        readonly notAsked: readonly NotAsked[];
      };
      void load();
      const names = triggeredAgents.map(({ agentId }) => agents.find(({ id }) => id === agentId)?.displayName ?? 'an agent');
      const said = names.length > 0
        ? `Sent. ${names.join(', ')} ${names.length === 1 ? 'answers in its own chat' : 'answer in their own chats'}.`
        : agents.length > 0 && notAsked.length === 0 ? 'Written down. No agent was asked: write @ and its name for that.' : 'Written down.';
      // All in one notice: only the last few of them stay, and on a phone the first would stand out of sight above the others
      return {
        said: [said, ...notAskedByReason(notAsked).map(({ who, reason }) => `${who} did not get the message: ${reason}`)].join(' '),
        isPartly: notAsked.length > 0,
      };
    });
    if (isPosted) setText(emptied(text));
  };

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }} data-testid="room">
      <strong style={{ overflowWrap: 'anywhere' }}>{room?.title ?? 'Room'}</strong>
      <ReadingLine reading={readings['room']} what="The messages of this room" onLoad={() => void load({ isByPerson: true })} />
      {room && (
        <>
          {agents.map(({ id, displayName, driverId }) => {
            const chatId = agentChats[id];
            return (
              <div key={id} className="gv-row-between" style={{ ...SMALL, flexWrap: 'wrap' }}>
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}><strong>@{displayName}</strong>{driverId && <span className="gv-muted"> {nameOfProgram(driverId)}</span>}</span>
                <span className="gv-row">
                  {chatId !== undefined && onSelectSession && (
                    <button type="button" className="gv-btn" aria-label={`Open the chat of ${displayName}`} onClick={() => onSelectSession(chatId)}>Open its chat</button>
                  )}
                  <button
                    type="button"
                    className="gv-btn"
                    disabled={isOff}
                    aria-label={`Take ${displayName} out of this room`}
                    onClick={() => void change('rooms.removeAgent', { participantId: id }, `${displayName} is no longer in this room. Its chat stays.`)}
                  >
                    Take out
                  </button>
                </span>
              </div>
            );
          })}
          {program !== undefined && (
            <div className="gv-row-wrap">
              <select className="gv-select" aria-label="Agent to add to this room" value={program} onChange={(event) => setNewAgent(DRIVER_IDS.find((id) => id === event.target.value))}>
                {programs.map((id) => <option key={id} value={id}>{nameOfProgram(id)}</option>)}
              </select>
              <button
                type="button"
                className="gv-btn"
                disabled={isOff}
                onClick={() => void change('rooms.addAgent', { driverId: program }, `${nameOfProgram(program)} is in this room now.`)}
              >
                <Plus size={12} /> Add this agent
              </button>
            </div>
          )}
          <Field label="Message">
            <textarea
              className="gv-input gv-grows"
              rows={Math.max(2, text.split('\n', MOST_ROWS).length)}
              placeholder={agents[0] ? `@${agents[0].displayName} …` : ''}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          <span className="gv-row-wrap">
            <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !text.trim()} onClick={() => void post()}>
              <MessageSquare size={12} /> Send
            </button>
            {isInIt
              ? <button type="button" className="gv-btn" disabled={isOff} onClick={() => void change('rooms.leave', {}, 'You left the room. It stays in the list.')}>Leave the room</button>
              : <button type="button" className="gv-btn" disabled={isOff} onClick={() => void change('rooms.join', {}, 'You are in the room.')}>Join the room</button>}
          </span>
          {messages.length === 0
            ? <div className="gv-muted" style={SMALL}>Nothing was written here yet.</div>
            : (
              <div className="gv-long-list" style={{ maxHeight: 360, gap: 8 }} aria-label="Messages, the newest first">
                {messages.toReversed().map(({ id, senderKind, senderDisplayName, content, createdAt }) => (
                  <div key={id} data-row={id}>
                    <div className="gv-muted" style={SMALL}>{senderKind === 'agent' ? senderDisplayName : 'You'}, {timeOf(createdAt)}</div>
                    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><LongText id={`room ${id}`} text={content} chars={SHOWN_CHARS} /></div>
                  </div>
                ))}
                {readings['older']?.problem !== undefined
                  ? <ReadingLine reading={readings['older']} what="The older messages" onLoad={() => loadOlder({ isByPerson: true })} />
                  : <ListEnd shown={messages.length} hasMore={hasOlder} onMore={() => loadOlder()} />}
              </div>
            )}
        </>
      )}
    </div>
  );
}
