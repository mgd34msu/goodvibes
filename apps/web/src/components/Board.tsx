/** The board: the cards of a project in their columns, and what comes onto it to be sorted. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import {
  addBoardCard, giveBackBoardCard, loadBoard, moveBoardCard, putOnBoard, takeBoardCard, whyNotDone, whyNotLoaded,
  type ClientRuntimeState, type GoodVibesClient, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  BOARD_COLUMN_NAMES, BOARD_COLUMNS, BOARD_SOURCES, cardTakenLine, heldBackLine, incomingCardLine,
  type BoardCard, type BoardColumn, type BoardSource, type IncomingItem,
} from '@goodvibes/contracts/board';
import { isRpcNotFound } from '../lib/rpc-helpers.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { Field } from './FormField.tsx';
import { ListEnd } from './ListEnd.tsx';
import { LongText } from './LongText.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

export interface BoardProps {
  readonly client: GoodVibesClient | null;
  /** Asks to confirm a sign-in when the host wants that. */
  readonly call: ProgramRpcCall;
  readonly state: Pick<ClientRuntimeState, 'connection' | 'projects' | 'boardChanges'>;
  readonly activeProjectId?: string | undefined;
  readonly activeSessionId?: string | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onError: (err: unknown) => void;
}

type Act = (run: () => Promise<string>) => Promise<boolean>;

const NO_ITEM = { repo: '', number: '', title: '', author: '', body: '' };

export function Board({ client, call, state, activeProjectId, activeSessionId, onNotify, onError }: BoardProps) {
  const [cards, setCards] = useState<readonly BoardCard[]>();
  const [problem, setProblem] = useState<string>();
  const [isOff, setOff] = useState(false);
  const [isBusy, setBusy] = useState(false);
  const [chosenProject, setChosenProject] = useState<string>();
  const [name, setName] = useState('');
  const reads = useRef({ last: 0, shown: 0 });

  const read = (): void => {
    if (!client) return;
    const at = ++reads.current.last;
    const isNewer = (): boolean => {
      if (at <= reads.current.shown) return false;
      reads.current.shown = at;
      return true;
    };
    loadBoard((method, params, options) => client.call(method, params, options)).then((now) => {
      if (!isNewer()) return;
      setCards(now);
      setProblem(undefined);
      setOff(false);
    }, (err: unknown) => {
      if (!isNewer()) return;
      setProblem(whyNotLoaded(err));
      setOff(isRpcNotFound(err));
    });
  };

  // Read again whenever a card changes, and when the connection is back.
  useEffect(() => {
    if (state.connection === 'connected') read();
  }, [client, state.connection, state.boardChanges]);

  const nextFree = useMemo(() => Math.min(...(cards ?? []).flatMap(({ hasActiveLease, leaseExpiresAt }) =>
    (hasActiveLease && leaseExpiresAt !== null ? [leaseExpiresAt] : []))), [cards]);
  // A card that was taken is free again when its time is over; nothing is sent then.
  useEffect(() => {
    if (!Number.isFinite(nextFree)) return undefined;
    const timer = setTimeout(read, Math.max(0, nextFree - Date.now()) + 1_000);
    return () => clearTimeout(timer);
  }, [cards, nextFree]);

  useEffect(() => () => { reads.current.shown = Number.POSITIVE_INFINITY; }, []);

  const act: Act = async (run) => {
    setBusy(true);
    try {
      onNotify(await run(), 'success');
      return true;
    } catch (err) {
      onError(err);
      return false;
    } finally {
      setBusy(false);
      read();
    }
  };

  const shownProject = chosenProject ?? activeProjectId ?? '';
  const projectNames = useMemo(() => {
    const names = new Map(state.projects.map(({ id, name: called }) => [id, called]));
    for (const id of [shownProject, ...(cards ?? []).map(({ projectId }) => projectId)]) {
      if (id && !names.has(id)) names.set(id, id);
    }
    return names;
  }, [cards, state.projects, shownProject]);
  const newIn = shownProject || activeProjectId || 'default';
  const shown = (cards ?? []).filter(({ projectId }) => !shownProject || projectId === shownProject);

  if (isOff) {
    return (
      <SwitchedOff client={client} call={call} moduleId="mod-contracts" onOn={read} onError={onError}>
        The board comes with the work contracts, which are switched off.
      </SwitchedOff>
    );
  }

  return (
    <div className="gv-dest-stack">
      <div className="gv-card">
        <div className="gv-row-wrap" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <strong>Board{cards ? ` (${shown.length})` : ''}</strong>
          <span className="gv-row-wrap">
            <select aria-label="Project of the board" className="gv-select" value={shownProject} onChange={(event) => setChosenProject(event.target.value)}>
              <option value="">All projects</option>
              {[...projectNames].map(([id, called]) => <option key={id} value={id}>{called}</option>)}
            </select>
            <input
              className="gv-input"
              style={{ width: 170 }}
              aria-label="Name under which you take cards"
              placeholder="Take cards as “You”"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </span>
        </div>
        <NewCard isBusy={isBusy || !client} onAdd={(card) => act(async () => {
          const { status } = await addBoardCard(call, { ...card, projectId: newIn });
          return `The card is under "${BOARD_COLUMN_NAMES[status]}".`;
        })} />
        {problem && <div className="gv-text-danger" role="alert">{whyNotDone('The board could not be loaded', problem)}</div>}
        {!cards && !problem && <div className="gv-muted" role="status">Loading…</div>}
        {cards && shown.length === 0 && <div className="gv-muted">No cards yet.</div>}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))', gap: 12, alignItems: 'start' }}>
          {BOARD_COLUMNS.map((column) => {
            const inColumn = shown.filter(({ status }) => status === column);
            if (inColumn.length === 0) return null;
            return (
              <Column
                key={column}
                column={column}
                cards={inColumn}
                projectOf={shownProject ? undefined : ({ projectId }) => projectNames.get(projectId) ?? projectId}
                isBusy={isBusy}
                onMove={(card, to) => void act(async () => {
                  await moveBoardCard(call, card, to);
                  return `"${card.title}" is under "${BOARD_COLUMN_NAMES[to]}".`;
                })}
                onTake={(card) => void act(async () => {
                  const taken = await takeBoardCard(call, card, name.trim() || 'You');
                  return `${cardTakenLine(taken) ?? 'Taken'}: "${card.title}"`;
                })}
                onGiveBack={(card) => void act(async () => {
                  await giveBackBoardCard(call, card);
                  return `"${card.title}" is free again.`;
                })}
              />
            );
          })}
        </div>
      </div>
      <Incoming isBusy={isBusy || !client} onPut={(item) => act(async () =>
        incomingCardLine(await putOnBoard(call, { ...item, projectId: newIn }, activeSessionId)))} />
    </div>
  );
}

function Column(props: {
  readonly column: BoardColumn;
  readonly cards: readonly BoardCard[];
  readonly projectOf?: ((card: BoardCard) => string) | undefined;
  readonly isBusy: boolean;
  readonly onMove: (card: BoardCard, to: BoardColumn) => void;
  readonly onTake: (card: BoardCard) => void;
  readonly onGiveBack: (card: BoardCard) => void;
}) {
  const { column, cards, projectOf, isBusy, onMove, onTake, onGiveBack } = props;
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  return (
    <section aria-label={BOARD_COLUMN_NAMES[column]} style={{ minWidth: 0 }}>
      <div className="gv-muted" style={{ marginBottom: 6 }}>{BOARD_COLUMN_NAMES[column]} ({cards.length})</div>
      <div className="gv-long-list">
        {cards.slice(0, drawn).map((card) => {
          const taken = cardTakenLine(card);
          const isTakeable = !taken && !card.quarantined && column !== 'done' && column !== 'blocked';
          return (
            <div key={card.id} className="gv-card" data-card={card.id} style={{ overflowWrap: 'anywhere' }}>
              <strong>{card.title}</strong>
              {projectOf && <div className="gv-muted">{projectOf(card)}</div>}
              {card.quarantined && <div style={{ color: 'var(--warn)' }}>{heldBackLine(card.quarantineReason)}</div>}
              {card.description && (
                <div style={{ whiteSpace: 'pre-wrap', fontSize: 12, marginTop: 4 }}><LongText text={card.description} chars={280} /></div>
              )}
              {taken && <div className="gv-muted" style={{ marginTop: 4 }}>{taken}</div>}
              <div className="gv-row-wrap" style={{ marginTop: 6 }}>
                <select
                  className="gv-select"
                  aria-label={`Column of ${card.title}`}
                  disabled={isBusy}
                  value={column}
                  onChange={(event) => onMove(card, event.target.value as BoardColumn)}
                >
                  {BOARD_COLUMNS.map((to) => <option key={to} value={to}>{BOARD_COLUMN_NAMES[to]}</option>)}
                </select>
                {isTakeable && <button type="button" className="gv-btn" disabled={isBusy} onClick={() => onTake(card)}>Take</button>}
                {taken && <button type="button" className="gv-btn" disabled={isBusy} onClick={() => onGiveBack(card)}>Give back</button>}
              </div>
            </div>
          );
        })}
        <ListEnd shown={drawn} hasMore={drawn < cards.length} onMore={() => setDrawn((rows) => rows + LIST_PAGE_ROWS)} />
      </div>
    </section>
  );
}

function NewCard({ isBusy, onAdd }: {
  readonly isBusy: boolean;
  readonly onAdd: (card: { readonly title: string; readonly description: string; readonly status: BoardColumn }) => Promise<boolean>;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<BoardColumn>('ready');
  return (
    <div className="gv-dest-stack" style={{ gap: 6, marginBottom: 12 }}>
      <div className="gv-row-wrap">
        <input className="gv-input" style={{ flex: 1, minWidth: 160 }} aria-label="Title of the new card" placeholder="New card" value={title} onChange={(event) => setTitle(event.target.value)} />
        <select className="gv-select" aria-label="Column of the new card" value={status} onChange={(event) => setStatus(event.target.value as BoardColumn)}>
          {BOARD_COLUMNS.map((column) => <option key={column} value={column}>{BOARD_COLUMN_NAMES[column]}</option>)}
        </select>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={isBusy || !title.trim()}
          onClick={async () => {
            const emptied = emptiedSince();
            if (!await onAdd({ title: title.trim(), description: description.trim(), status })) return;
            setTitle(emptied(title));
            setDescription(emptied(description));
          }}
        >
          <Plus size={12} /> Add
        </button>
      </div>
      {title && (
        <textarea className="gv-input" rows={2} aria-label="Description of the new card" placeholder="Description (if you like)" value={description} onChange={(event) => setDescription(event.target.value)} />
      )}
    </div>
  );
}

function Incoming({ isBusy, onPut }: {
  readonly isBusy: boolean;
  readonly onPut: (item: Omit<IncomingItem, 'projectId'>) => Promise<boolean>;
}) {
  const [forge, setForge] = useState<BoardSource>('github');
  const [kind, setKind] = useState<IncomingItem['kind']>('pr');
  const [typed, setTyped] = useState(NO_ITEM);
  const field = (key: keyof typeof NO_ITEM, label: string, width: number | undefined, example?: string) => (
    <div style={width ? { width } : { flex: 1, minWidth: 160 }}>
      <Field label={label}>
        <input
          className="gv-input"
          style={{ width: '100%' }}
          placeholder={example}
          value={typed[key]}
          onChange={(event) => setTyped((now) => ({ ...now, [key]: event.target.value }))}
        />
      </Field>
    </div>
  );
  return (
    <div className="gv-card gv-dest-stack" style={{ gap: 6 }}>
      <strong>Put a pull request or an issue on the board</strong>
      <span className="gv-muted" style={{ fontSize: 12 }}>Its text is checked first. When it looks like instructions to an agent, the card is held back until you move it.</span>
      <div className="gv-row-wrap" style={{ alignItems: 'flex-end' }}>
        <select className="gv-select" aria-label="Where it comes from" value={forge} onChange={(event) => setForge(event.target.value as BoardSource)}>
          {Object.entries(BOARD_SOURCES).map(([id, called]) => <option key={id} value={id}>{called}</option>)}
        </select>
        <select className="gv-select" aria-label="What it is" value={kind} onChange={(event) => setKind(event.target.value as IncomingItem['kind'])}>
          <option value="pr">Pull request</option>
          <option value="issue">Issue</option>
        </select>
        {field('repo', 'Repository', undefined, 'owner/name')}
        {field('number', 'Number', 90)}
      </div>
      <div className="gv-row-wrap">
        {field('title', 'Title', undefined)}
        {field('author', 'Who wrote it', 160)}
      </div>
      <textarea className="gv-input" rows={2} aria-label="Text" placeholder="Text" value={typed.body} onChange={(event) => setTyped((now) => ({ ...now, body: event.target.value }))} />
      <span>
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={isBusy || !typed.repo.trim() || !typed.number.trim() || !typed.title.trim() || !typed.author.trim()}
          onClick={async () => {
            const isPut = await onPut({
              forge, kind,
              repo: typed.repo.trim(),
              number: typed.number.trim(),
              title: typed.title.trim(),
              author: typed.author.trim(),
              ...(typed.body.trim() ? { body: typed.body.trim() } : {}),
            });
            if (isPut) setTyped((now) => (now === typed ? NO_ITEM : now));
          }}
        >
          Put on the board
        </button>
      </span>
    </div>
  );
}
