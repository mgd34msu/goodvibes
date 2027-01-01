/** Rooms: one conversation that several agents are asked from, each with its name. */
import { useEffect, useState } from 'react';
import { MessageSquare, Plus, Users } from 'lucide-react';
import { isNotInstalled, nameOfProgram, type ClientRuntimeState, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import {
  ABOUT_ROOMS,
  addAgentTo,
  agentsIn,
  agentsWorkIn,
  askForRoom,
  createRoom,
  isInRoom,
  joinRoom,
  leaveRoom,
  loadRooms,
  programsToAdd,
  ROOM_NAME_CHARS,
  roomIsMade,
  takeAgentOut,
  withNewest,
  withOlder,
  writeInRoom,
  type RoomPage,
} from '@goodvibes/client-runtime/rooms';
import type { DriverId, ProjectRecord, RoomRecord } from '@goodvibes/contracts';
import { usePlaceState } from '../lib/page-state.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { isUpToDate, useListReading, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useAct } from '../lib/use-action.ts';
import type { Notify } from '../lib/use-client-calls.ts';
import { Field } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { ProgramChoice } from './ProgramChoice.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { Tab } from './Tab.tsx';

interface RoomsProps {
  readonly client: GoodVibesClient | null;
  /** Asks for the passkey when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly isConnected: boolean;
  /** Counts up with everything that happens in a room. */
  readonly changes: number | undefined;
  readonly projects: readonly ProjectRecord[];
  readonly drivers: ClientRuntimeState['drivers'];
  /** The project of the open chat. The agents of a new room work there. */
  readonly projectId: string | undefined;
  readonly onSelectSession?: ((sessionId: string) => void) | undefined;
  readonly onNotify: Notify;
}

const SHOWN_CHARS = 1_200;
/** Of the field for a message, before it scrolls. */
const MOST_ROWS = 8;

const SMALL = { fontSize: 12 } as const;

const timeOf = (at: number): string => new Date(at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });

export function Rooms(props: RoomsProps) {
  const { client, call, isConnected, changes, projects, projectId, onNotify } = props;
  const [chosenId, setChosenId] = usePlaceState<string | undefined>('rooms.chosen', undefined);
  const [title, setTitle] = useState('');
  const { list, reading, load } = useListReading<RoomRecord>(client, isConnected, changes, loadRooms);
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

  const worksIn = agentsWorkIn(projects, projectId);
  const create = async (): Promise<void> => {
    const emptied = emptiedSince();
    const isMade = await act(async () => {
      const room = await createRoom(call, title, projectId);
      setChosenId(room.id);
      return roomIsMade(room);
    });
    if (isMade) setTitle(emptied(title));
  };

  return (
    <div className="gv-dest-stack" data-testid="rooms">
      <div className="gv-card gv-dest-stack" style={{ gap: 8 }}>
        <strong className="gv-row"><Users size={13} /> Rooms{list.total > 0 ? ` (${list.total})` : ''}</strong>
        <div className="gv-muted" style={SMALL}>{ABOUT_ROOMS}</div>
        <LoadStatusLine reading={reading} what="The rooms" onLoad={() => void load()} />
        {isUpToDate(reading) && list.total === 0 && <div className="gv-muted" style={SMALL}>There is no room yet.</div>}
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
            <LoadMore shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
          </div>
        )}
        <form className="gv-row-wrap" onSubmit={(event) => { event.preventDefault(); void create(); }}>
          <input
            className="gv-input"
            style={{ flex: '1 1 160px', minWidth: 0 }}
            aria-label="Name of a new room"
            placeholder="Name of a new room"
            maxLength={ROOM_NAME_CHARS}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <button type="submit" className="gv-btn gv-btn-accent" disabled={isBusy || !isConnected || !title.trim()}>
            <Plus size={12} /> Add the room
          </button>
        </form>
        {title.trim() && worksIn !== undefined && <div className="gv-muted" style={SMALL}>{worksIn}</div>}
      </div>
      {[...new Set([...list.items.map(({ id }) => id), ...(shownId === undefined ? [] : [shownId])])].map((id) => (
        <Tab key={id} id={id} shown={shownId}><Room {...props} roomId={id} /></Tab>
      ))}
    </div>
  );
}

function Room({ client, call, isConnected, changes, projects, drivers, onSelectSession, onNotify, roomId }: RoomsProps & { readonly roomId: string }) {
  const [page, setPage] = useState<RoomPage>();
  const [text, setText] = useState('');
  const [newAgent, setNewAgent] = usePlaceState<DriverId | undefined>(`typed.rooms.agent ${roomId}`, undefined);
  const { readings, read } = useReadings(client);
  const { act, isBusy } = useAct(client, onNotify);
  const isOff = isBusy || !isConnected;

  const load = (why?: WhyRead): Promise<void> =>
    read<RoomPage>('room', ...askForRoom(roomId), (now) => setPage((before) => withNewest(before, now)), why);
  const loadOlder = (why?: WhyRead): void => {
    const [oldest] = page?.messages ?? [];
    if (!oldest) return;
    void read<RoomPage>('older', ...askForRoom(roomId, oldest), (older) => setPage((before) => before && withOlder(before, oldest, older)), why);
  };
  useReadingByItself(client, isConnected, changes, load);

  const { room, agentChats = {}, messages = [], hasOlder = false } = page ?? {};
  const agents = room ? agentsIn(room) : [];
  const programs = room ? programsToAdd(room) : [];
  const program = programs.find((id) => id === newAgent) ?? programs.find((id) => !isNotInstalled(drivers, id)) ?? programs[0];
  const worksIn = agentsWorkIn(projects, room?.projectId);

  const change = (run: () => Promise<string> | ReturnType<typeof writeInRoom>): Promise<boolean> => act(async () => {
    const done = await run();
    void load();
    return done;
  });
  const post = async (to: RoomRecord): Promise<void> => {
    const emptied = emptiedSince();
    if (await change(() => writeInRoom(call, to, text))) setText(emptied(text));
  };

  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 8 }} data-testid="room">
      <strong style={{ overflowWrap: 'anywhere' }}>{room?.title ?? 'Room'}</strong>
      <LoadStatusLine reading={readings['room']} what="The messages of this room" onLoad={() => void load({ isByPerson: true })} />
      {room && (
        <>
          {worksIn !== undefined && <div className="gv-muted" style={SMALL}>{worksIn}</div>}
          {agents.map((agent) => {
            const { id, displayName, driverId } = agent;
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
                    onClick={() => void change(() => takeAgentOut(call, roomId, agent))}
                  >
                    Take out
                  </button>
                </span>
              </div>
            );
          })}
          {program !== undefined && (
            <div className="gv-row-wrap">
              <ProgramChoice label="Agent to add to this room" client={client} programs={drivers} ids={programs} value={program} onChange={setNewAgent} />
              <button
                type="button"
                className="gv-btn"
                disabled={isOff}
                onClick={() => void change(() => addAgentTo(call, roomId, program, nameOfProgram(program)))}
              >
                <Plus size={12} /> Add this agent
              </button>
            </div>
          )}
          <Field label="Message">
            <textarea
              className="gv-input"
              rows={Math.max(2, text.split('\n', MOST_ROWS).length)}
              placeholder={agents[0] ? `@${agents[0].displayName} …` : ''}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          <span className="gv-row-wrap">
            <button type="button" className="gv-btn gv-btn-accent" disabled={isOff || !text.trim()} onClick={() => void post(room)}>
              <MessageSquare size={12} /> Send
            </button>
            {isInRoom(room)
              ? <button type="button" className="gv-btn" disabled={isOff} onClick={() => void change(() => leaveRoom(call, roomId))}>Leave the room</button>
              : <button type="button" className="gv-btn" disabled={isOff} onClick={() => void change(() => joinRoom(call, roomId))}>Join the room</button>}
          </span>
          {messages.length === 0
            ? <div className="gv-muted" style={SMALL}>Nothing was written here yet.</div>
            : (
              <div className="gv-long-list" style={{ maxHeight: 360, gap: 8 }} aria-label="Messages, the newest first">
                {messages.toReversed().map(({ id, senderKind, senderDisplayName, content, createdAt }) => (
                  <div key={id} data-row={id}>
                    <div className="gv-muted" style={SMALL}>{senderKind === 'agent' ? senderDisplayName : 'You'}, {timeOf(createdAt)}</div>
                    <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><ExpandableText id={`room ${id}`} text={content} chars={SHOWN_CHARS} /></div>
                  </div>
                ))}
                {readings['older']?.problem !== undefined
                  ? <LoadStatusLine reading={readings['older']} what="The older messages" onLoad={() => loadOlder({ isByPerson: true })} />
                  : <LoadMore shown={messages.length} hasMore={hasOlder} onMore={() => loadOlder()} />}
              </div>
            )}
        </>
      )}
    </div>
  );
}
