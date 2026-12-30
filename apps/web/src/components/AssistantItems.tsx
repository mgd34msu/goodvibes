/** The list of the assistant: what it has an eye on, the next first, and what is over. */
import { useState } from 'react';
import { Circle, CircleCheck, Pencil, Undo2, X } from 'lucide-react';
import {
  itemDraft, itemLine, itemProblem, itemToSave, loadAssistantItems, NEW_ITEM, openAboutLabel, saveAssistantItem, setAssistantItemState, type ItemDraft,
} from '@goodvibes/client-runtime';
import type { AssistantItem } from '@goodvibes/contracts';
import { isOpenItem } from '@goodvibes/contracts/assistant-calls';
import { callOf } from '../lib/asking-in-turn.ts';
import type { AssistantHere } from '../lib/assistant-here.ts';
import { useActiveClientStore, useClientStore, type ClientStore } from '../lib/client-store.ts';
import { usePlaceState } from '../lib/page-place.ts';
import { isUpToDate, useListReading } from '../lib/readings.ts';
import { useClientCalls } from '../lib/use-client-calls.ts';
import type { AssistantPart } from './AssistantParts.tsx';
import type { Edited } from './EntryRow.tsx';
import { COLUMN, WARNING } from './FormField.tsx';
import { ListEnd } from './ListEnd.tsx';
import { ListParts } from './ListParts.tsx';
import { LongText } from './LongText.tsx';
import { ReadingLine } from './ReadingLine.tsx';

type Page = Pick<AssistantPart, 'client' | 'isConnected' | 'onNotify'>;

const NOTE_CHARS = 400;

function ItemFields({ draft, of, onChange }: { readonly draft: ItemDraft; readonly of: string; readonly onChange: (draft: ItemDraft) => void }) {
  const change = (part: Partial<ItemDraft>): void => onChange({ ...draft, ...part });
  return (
    <>
      <div className="gv-row">
        <label style={{ ...COLUMN, flex: 1, minWidth: 0, fontSize: 12 }}>
          Day
          <input className="gv-input" type="date" aria-label={`Day of ${of}`} value={draft.day} onChange={(event) => change({ day: event.target.value })} />
        </label>
        <label style={{ ...COLUMN, flex: 1, minWidth: 0, fontSize: 12 }}>
          Time
          <input className="gv-input" type="time" aria-label={`Time of ${of}`} value={draft.time} onChange={(event) => change({ time: event.target.value })} />
        </label>
      </div>
      <textarea className="gv-input" rows={2} placeholder="Notes" aria-label={`Notes on ${of}`} value={draft.note} onChange={(event) => change({ note: event.target.value })} />
    </>
  );
}

/** A new one. Its day and its notes are asked for once there is something to have them. */
function NewItem({ client, onNotify, onAdded }: Pick<Page, 'client' | 'onNotify'> & { readonly onAdded: () => void }) {
  const [draft, setDraft] = usePlaceState('typed.assistant.item', NEW_ITEM);
  const { run } = useClientCalls(client, onNotify);
  const problem = itemProblem(draft);
  const isBegun = draft !== NEW_ITEM && (draft.title + draft.note + draft.day).trim() !== '';
  return (
    <form
      className="gv-card"
      onSubmit={(event) => {
        event.preventDefault();
        if (problem) return;
        void run((c) => saveAssistantItem(callOf(c), itemToSave(draft)), () => {
          setDraft((now) => (now === draft ? NEW_ITEM : now));
          onAdded();
        });
      }}
    >
      <div className="gv-row">
        <input
          className="gv-input"
          style={{ flex: 1 }}
          aria-label="Something for it to keep an eye on"
          placeholder="Something to keep an eye on"
          value={draft.title}
          onChange={(event) => setDraft({ ...draft, title: event.target.value })}
        />
        <button type="submit" className="gv-btn gv-btn-accent" disabled={problem !== undefined}>Add</button>
      </div>
      {isBegun && <ItemFields draft={draft} of="the new one" onChange={setDraft} />}
      {isBegun && draft.title.trim() && problem && <div style={WARNING} role="status">{problem}.</div>}
    </form>
  );
}

/** The chats this window knows, so that only one that is there is offered. */
const useIsThere = (store: ClientStore, sessionId: string | undefined): boolean =>
  useClientStore(store, ({ sessions }) => sessionId !== undefined && sessions.some(({ id }) => id === sessionId));

function ItemRow({ item, here, store, edited, onEdit, onSave, onState }: {
  readonly item: AssistantItem;
  readonly here: AssistantHere;
  readonly store: ClientStore;
  readonly edited: ItemDraft | undefined;
  readonly onEdit: (draft: ItemDraft | undefined) => void;
  readonly onSave: (draft: ItemDraft) => void;
  readonly onState: (state: 'open' | 'done' | 'dropped') => void;
}) {
  const { title, note, state, about, agentSessionId } = item;
  const isOpen = isOpenItem(item);
  const isAgentThere = useIsThere(store, agentSessionId);
  const line = itemLine(item);
  const problem = edited && itemProblem(edited);
  return (
    <div className="gv-item-row" data-row={item.id}>
      <button
        type="button"
        className="gv-icon-btn gv-item-check"
        title={isOpen ? 'Done' : 'Bring back'}
        aria-label={isOpen ? `${title} is done` : `Bring ${title} back`}
        onClick={() => onState(isOpen ? 'done' : 'open')}
      >
        {isOpen ? <><Circle size={17} className="gv-item-empty" /><CircleCheck size={17} className="gv-item-hover" /></> : state === 'done' ? <CircleCheck size={17} /> : <X size={17} />}
      </button>
      <div className="gv-item-texts">
        <div>{title}</div>
        {state === 'needsYou' && <div className="gv-item-line needs-you">It can’t go on without you</div>}
        {line && <div className="gv-item-line">{line}</div>}
        {note && !edited && <div className="gv-item-line" style={{ whiteSpace: 'pre-wrap' }}><LongText id={`item ${item.id}`} text={note} chars={NOTE_CHARS} /></div>}
        {(isAgentThere || (about && about.source !== 'agent' && about.source !== 'chat')) && !edited && (
          <div className="gv-item-links">
            {isAgentThere && agentSessionId && (
              <button type="button" className="gv-about-open" onClick={() => here.openAbout({ source: 'agent', id: agentSessionId })}>Open Agent</button>
            )}
            {about && about.source !== 'agent' && about.source !== 'chat' && (
              <button type="button" className="gv-about-open" title={about.title} onClick={() => here.openAbout(about)}>{openAboutLabel(about)}</button>
            )}
          </div>
        )}
        {edited && (
          <form
            className="gv-dest-stack"
            style={{ gap: 8, marginTop: 6 }}
            aria-label={`Change ${title}`}
            onSubmit={(event) => {
              event.preventDefault();
              if (!problem) onSave(edited);
            }}
          >
            <input className="gv-input" aria-label="What it is about" value={edited.title} onChange={(event) => onEdit({ ...edited, title: event.target.value })} />
            <ItemFields draft={edited} of={title} onChange={onEdit} />
            {problem && <div style={WARNING} role="status">{problem}.</div>}
            <div className="gv-row">
              <button type="submit" className="gv-btn gv-btn-accent" disabled={problem !== undefined}>Save</button>
              <button type="button" className="gv-btn" onClick={() => onEdit(undefined)}>Cancel</button>
            </div>
          </form>
        )}
      </div>
      <div className="gv-row" style={{ gap: 2 }}>
        {isOpen ? (
          <>
            <button type="button" className="gv-icon-btn" title="Change" aria-label={`Change ${title}`} aria-expanded={edited !== undefined} onClick={() => onEdit(edited ? undefined : itemDraft(item))}><Pencil size={13} /></button>
            <button type="button" className="gv-icon-btn" title="Let go" aria-label={`Let ${title} go`} onClick={() => onState('dropped')}><X size={14} /></button>
          </>
        ) : (
          <button type="button" className="gv-icon-btn" title="Bring back" aria-label={`Bring ${title} back`} onClick={() => onState('open')}><Undo2 size={14} /></button>
        )}
      </div>
    </div>
  );
}

function Items({ client, isConnected, onNotify, here, store, isOver, changes }: Page & {
  readonly here: AssistantHere;
  readonly store: ClientStore;
  readonly isOver: boolean;
  readonly changes: number | string | undefined;
}) {
  const [edited, setEdited] = usePlaceState<Edited<ItemDraft> | undefined>('typed.assistant.edited', undefined);
  const { list, reading, load } = useListReading<AssistantItem>(client, isConnected, changes, (call, { limit, offset }) =>
    loadAssistantItems(call, { ...(isOver ? { over: true } : {}), limit, offset }));
  const { run } = useClientCalls(client, onNotify);
  const setState = (item: AssistantItem, state: 'open' | 'done' | 'dropped'): void => {
    list.change((rows) => rows.filter(({ id }) => id !== item.id));
    void run((c) => setAssistantItemState(callOf(c), item, state)).then(() => load({ isByPerson: true, isChanged: true }));
  };
  const save = (item: AssistantItem, draft: ItemDraft): void => {
    void run((c) => saveAssistantItem(callOf(c), itemToSave(draft, item)), async () => {
      setEdited((now) => (now?.draft === draft ? undefined : now));
      await load({ isByPerson: true, isChanged: true });
    });
  };
  return (
    <div className="gv-card">
      <ReadingLine reading={reading} what="Its list" onLoad={() => void load({ isByPerson: true })} />
      {isUpToDate(reading) && list.items.length === 0 && (
        <div className="gv-muted">{isOver ? 'Nothing is done yet.' : 'Nothing is on it now. It adds what it finds, and what you tell it in the chat.'}</div>
      )}
      <ListParts rows={list.items}>
        {(item) => (
          <ItemRow
            item={item}
            here={here}
            store={store}
            edited={edited?.id === item.id ? edited.draft : undefined}
            onEdit={(draft) => setEdited(draft && { id: item.id, draft })}
            onSave={(draft) => save(item, draft)}
            onState={(state) => setState(item, state)}
          />
        )}
      </ListParts>
      <ListEnd shown={list.items.length} hasMore={list.hasMore} onMore={list.loadMore} />
    </div>
  );
}

export function AssistantItems({ here, ...page }: Page & { readonly here: AssistantHere }) {
  const store = useActiveClientStore();
  return store && <Lists {...page} here={here} store={store} />;
}

function Lists({ here, store, ...page }: Page & { readonly here: AssistantHere; readonly store: ClientStore }) {
  const [isOver, setOver] = usePlaceState('assistant.over', false);
  const changes = useClientStore(store, (now) => now.listChanges?.assistant);
  const [added, setAdded] = useState(0);
  return (
    <>
      <NewItem client={page.client} onNotify={page.onNotify} onAdded={() => { setOver(false); setAdded((n) => n + 1); }} />
      <div className="gv-segmented" role="group" aria-label="Which of them" style={{ width: 'fit-content', marginLeft: 0 }}>
        <button type="button" className={`gv-segmented-btn ${isOver ? '' : 'active'}`} aria-pressed={!isOver} onClick={() => setOver(false)}>Open</button>
        <button type="button" className={`gv-segmented-btn ${isOver ? 'active' : ''}`} aria-pressed={isOver} onClick={() => setOver(true)}>Done</button>
      </div>
      <Items key={String(isOver)} {...page} here={here} store={store} isOver={isOver} changes={`${changes ?? ''} ${added}`} />
    </>
  );
}
