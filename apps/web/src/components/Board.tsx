/** The board: the cards of a project in their columns, and what comes onto it to be sorted. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import {
  addBoardCard, deleteBoardCard, editBoardCard, giveBackBoardCard, loadBoard, moveBoardCard, putOnBoard, takeBoardCard, whyNotDone,
  whyNotLoaded, type ClientRuntimeState, type GoodVibesClient, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { listedProjects } from '@goodvibes/contracts';
import {
  BOARD_COLUMN_NAMES, BOARD_COLUMNS, BOARD_SOURCES, BOARD_WITHOUT_PROJECT, cardTakenLine, heldBackLine, INCOMING_IS_CHECKED, REWORDED_MEANWHILE,
  TEXT_NOT_CHECKED, type BoardCard, type BoardColumn, type BoardSource, type IncomingItem,
} from '@goodvibes/contracts/board';
import { useSwitchings } from '../lib/use-changes.ts';
import { usePlaceState } from '../lib/page-state.ts';
import { useProjectOfForm } from '../lib/form-project.ts';
import { WithFullRights } from '../lib/rights.ts';
import { isRpcNotFound } from '../lib/rpc-helpers.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { useAct, type Act } from '../lib/use-action.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { Field } from './FormField.tsx';
import { LoadMore } from './LoadMore.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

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

const NO_ITEM = { repo: '', number: '', title: '', author: '', body: '' };

/** What is typed for a card that is being reworded, and the card as it was then. */
interface Rewording {
  readonly from: BoardCard;
  readonly title: string;
  readonly description: string;
}

export function Board({ client, call, state, activeProjectId, activeSessionId, onNotify, onError }: BoardProps) {
  const [cards, setCards] = useState<readonly BoardCard[]>();
  const [problem, setProblem] = useState<string>();
  const [isOff, setOff] = useState(false);
  /** What is typed for the board stays with its project, so the board stays there too until it is sent. */
  const [isCardBegun, setCardBegun] = usePlaceState('typed.board.cardBegun', false);
  const [isItemBegun, setItemBegun] = usePlaceState('typed.board.itemBegun', false);
  const isBegun = isCardBegun || isItemBegun;
  const [shownProject = '', setShownProject] = useProjectOfForm('board.shown', activeProjectId, isBegun);
  /** Where new cards go while all projects are shown. */
  const [openProject] = useProjectOfForm('typed.board.project', activeProjectId, isBegun);
  /** By card. They stay when a card goes to another column meanwhile. */
  const [rewordings, setRewordings] = usePlaceState<Readonly<Record<string, Rewording | undefined>>>('typed.board.rewordings', {});
  const [leaving, setLeaving] = useState<BoardCard>();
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

  const switchings = useSwitchings();
  // Read again whenever a card changes, when the connection is back, and when the contracts were switched on or off.
  useEffect(() => {
    if (state.connection === 'connected') read();
  }, [client, state.connection, state.boardChanges, switchings]);

  const nextFree = useMemo(() => Math.min(...(cards ?? []).flatMap(({ hasActiveLease, leaseExpiresAt }) =>
    (hasActiveLease && leaseExpiresAt !== null ? [leaseExpiresAt] : []))), [cards]);
  // A card that was taken is free again when its time is over; nothing is sent then.
  useEffect(() => {
    if (!Number.isFinite(nextFree)) return undefined;
    const timer = setTimeout(read, Math.max(0, nextFree - Date.now()) + 1_000);
    return () => clearTimeout(timer);
  }, [cards, nextFree]);

  const { act: actOnce, isBusy } = useAct(client, onNotify);
  const act: Act = (run) => actOnce(run).finally(read);
  // Checking an item takes as long as the decision model does. The cards don't wait for it.
  const { act: actOnItem, isBusy: isCheckingItem } = useAct(client, onNotify);

  const projectNames = useMemo(() => {
    const names = new Map(listedProjects(state.projects).map(({ id, name: called }) => [id, called]));
    for (const id of [shownProject, openProject, ...(cards ?? []).map(({ projectId }) => projectId)]) {
      const called = state.projects.find((project) => project.id === id)?.name;
      if (id && !names.has(id) && (called || id !== openProject)) names.set(id, called ?? id);
    }
    return names;
  }, [cards, state.projects, shownProject, openProject]);
  const newIn = shownProject || openProject || BOARD_WITHOUT_PROJECT;
  const goesTo = shownProject || projectNames.size < 2 ? undefined : projectNames.get(newIn);
  const shown = (cards ?? []).filter(({ projectId }) => !shownProject || projectId === shownProject);
  const setRewording = (id: string, to: Rewording | undefined): void => setRewordings((now) => ({ ...now, [id]: to }));

  if (isOff) {
    return (
      <ModuleOffNotice client={client} call={call} moduleId="mod-contracts" onOn={read} onError={onError}>
        The board comes with the work contracts, which are switched off.
      </ModuleOffNotice>
    );
  }

  return (
    <div className="gv-dest-stack">
      <div className="gv-card">
        <div className="gv-row-wrap" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
          <strong>Board{cards ? ` (${shown.length})` : ''}</strong>
          <select aria-label="Project of the board" className="gv-select" value={shownProject} onChange={(event) => setShownProject(event.target.value)}>
            <option value="">All projects</option>
            {[...projectNames].map(([id, called]) => <option key={id} value={id}>{called}</option>)}
          </select>
        </div>
        <NewCard isBusy={isBusy} goesTo={goesTo} onBegun={setCardBegun} onAdd={(card) => act(async () => {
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
                  const taken = await takeBoardCard(call, card);
                  return `${cardTakenLine(taken) ?? 'Taken'}: "${card.title}"`;
                })}
                onGiveBack={(card) => void act(async () => {
                  await giveBackBoardCard(call, card);
                  return `"${card.title}" is free again.`;
                })}
                onEdit={(card) => setRewording(card.id, { from: card, title: card.title, description: card.description })}
                onDelete={setLeaving}
                formOf={(card) => {
                  const typed = rewordings[card.id];
                  return typed && (
                    <RewordCard
                      card={card}
                      typed={typed}
                      isBusy={isBusy}
                      onType={(text) => setRewording(card.id, { ...typed, ...text })}
                      onCancel={() => setRewording(card.id, undefined)}
                      onSave={async (text) => {
                        if (await act(async () => `Saved "${(await editBoardCard(call, card, text)).title}".`)) setRewording(card.id, undefined);
                      }}
                    />
                  );
                }}
              />
            );
          })}
        </div>
      </div>
      <WithFullRights>
        <Incoming
          isBusy={isCheckingItem}
          isChecking={isCheckingItem && client !== null}
          goesTo={goesTo}
          onBegun={setItemBegun}
          onPut={(item) => actOnItem(() => putOnBoard(call, { ...item, projectId: newIn }, activeSessionId)).finally(read)}
        />
      </WithFullRights>
      {leaving && (
        <ConfirmDialog
          open
          danger
          title="Delete Card?"
          message={`Delete "${leaving.title}" from the board?`}
          confirmLabel="Delete Card"
          onCancel={() => setLeaving(undefined)}
          onConfirm={() => {
            setLeaving(undefined);
            void act(async () => {
              await deleteBoardCard(call, leaving);
              return `Deleted "${leaving.title}".`;
            });
          }}
        />
      )}
    </div>
  );
}

function CardText({ card: { id, description } }: { readonly card: BoardCard }) {
  return description ? <div style={{ whiteSpace: 'pre-wrap', fontSize: 12, marginTop: 4 }}><ExpandableText id={`card ${id}`} text={description} chars={280} /></div> : null;
}

function RewordCard({ card, typed, isBusy, onType, onSave, onCancel }: {
  readonly card: BoardCard;
  readonly typed: Rewording;
  readonly isBusy: boolean;
  readonly onType: (text: { readonly title?: string; readonly description?: string }) => void;
  readonly onSave: (text: { readonly title: string; readonly description: string }) => void;
  readonly onCancel: () => void;
}) {
  const { from, title, description } = typed;
  return (
    <div className="gv-dest-stack" style={{ gap: 6, marginTop: 6 }}>
      <input className="gv-input" aria-label={`Title of ${from.title}`} value={title} onChange={(event) => onType({ title: event.target.value })} />
      <textarea className="gv-input" rows={6} aria-label={`Description of ${from.title}`} placeholder="Description (if you like)" value={description} onChange={(event) => onType({ description: event.target.value })} />
      {(card.title !== from.title || card.description !== from.description) && (
        <div>
          <div role="status" style={{ color: 'var(--warn)' }}>{REWORDED_MEANWHILE}</div>
          <CardText card={card} />
        </div>
      )}
      <div className="gv-row-wrap">
        <button type="button" className="gv-btn gv-btn-accent" disabled={isBusy || !title.trim()} onClick={() => onSave({ title: title.trim(), description: description.trim() })}>Save</button>
        <button type="button" className="gv-btn" onClick={onCancel}>Cancel</button>
      </div>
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
  readonly onEdit: (card: BoardCard) => void;
  readonly onDelete: (card: BoardCard) => void;
  /** The form in which the card is reworded, when it is. */
  readonly formOf: (card: BoardCard) => ReactNode;
}) {
  const { column, cards, projectOf, isBusy, onMove, onTake, onGiveBack, onEdit, onDelete, formOf } = props;
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  return (
    <section aria-label={BOARD_COLUMN_NAMES[column]} style={{ minWidth: 0 }}>
      <div className="gv-muted" style={{ marginBottom: 6 }}>{BOARD_COLUMN_NAMES[column]} ({cards.length})</div>
      <div className="gv-long-list">
        {cards.slice(0, drawn).map((card) => {
          const taken = cardTakenLine(card);
          const isTakeable = !taken && !card.quarantined && column !== 'done' && column !== 'blocked';
          const form = formOf(card);
          return (
            <div key={card.id} className="gv-card" data-card={card.id} data-row={card.id} style={{ overflowWrap: 'anywhere' }}>
              <strong>{card.title}</strong>
              {projectOf && <div className="gv-muted">{projectOf(card)}</div>}
              {card.quarantined && <div style={{ color: 'var(--warn)' }}>{heldBackLine(card.quarantineReason)}</div>}
              {card.unchecked && <div style={{ color: 'var(--warn)' }}>{TEXT_NOT_CHECKED}</div>}
              {form ?? <CardText card={card} />}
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
                {!form && <button type="button" className="gv-btn" onClick={() => onEdit(card)}>Edit</button>}
                <button type="button" className="gv-btn" disabled={isBusy} onClick={() => onDelete(card)}>Delete</button>
              </div>
            </div>
          );
        })}
        <LoadMore shown={drawn} hasMore={drawn < cards.length} onMore={() => setDrawn((rows) => rows + LIST_PAGE_ROWS)} />
      </div>
    </section>
  );
}

/** What the two forms of the board tell it, and it them. */
interface FormOnBoard {
  /** The project it is for, when the board doesn't say that itself because it shows all of them. */
  readonly goesTo: string | undefined;
  /** Whether something is typed there. */
  readonly onBegun: (isBegun: boolean) => void;
}

const GoesTo = ({ project }: { readonly project: string | undefined }) => (project === undefined ? null : <span className="gv-muted" style={{ fontSize: 12 }}>It goes to {project}.</span>);

function NewCard({ isBusy, goesTo, onBegun, onAdd }: FormOnBoard & {
  readonly isBusy: boolean;
  readonly onAdd: (card: { readonly title: string; readonly description: string; readonly status: BoardColumn }) => Promise<boolean>;
}) {
  const [title, setTitle] = usePlaceState('typed.board.title', '');
  const [description, setDescription] = usePlaceState('typed.board.description', '');
  const [status, setStatus] = usePlaceState<BoardColumn>('typed.board.column', 'ready');
  const isBegun = title !== '';
  useEffect(() => onBegun(isBegun), [isBegun]);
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
      {title && <GoesTo project={goesTo} />}
    </div>
  );
}

function Incoming({ isBusy, isChecking, goesTo, onBegun, onPut }: FormOnBoard & {
  readonly isBusy: boolean;
  readonly isChecking: boolean;
  readonly onPut: (item: Omit<IncomingItem, 'projectId'>) => Promise<boolean>;
}) {
  const [forge, setForge] = usePlaceState<BoardSource>('typed.board.from', 'github');
  const [kind, setKind] = usePlaceState<IncomingItem['kind']>('typed.board.kind', 'pr');
  const [typed, setTyped] = usePlaceState('typed.board.item', NO_ITEM);
  const isBegun = Object.values(typed).some((text) => text !== '');
  useEffect(() => onBegun(isBegun), [isBegun]);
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
      <strong>Put a Pull Request or an Issue on the Board</strong>
      <span className="gv-muted" style={{ fontSize: 12 }}>{INCOMING_IS_CHECKED}</span>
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
      {isBegun && <GoesTo project={goesTo} />}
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
          {isChecking ? 'Checking…' : 'Put It on the Board'}
        </button>
      </span>
    </div>
  );
}
