/** Dates to remember, the gifts there were for them, and plans. */
import { useState, type RefObject } from 'react';
import { Trash2 } from 'lucide-react';
import {
  addGift, changeGift, changePlan, comingOccasions, deleteGift, deletePlan, giftDraft, giftPrice, giftProblem, loadGifts, loadOccasions, NEW_OCCASION,
  NEW_PLAN, newGift, OCCASION_KINDS, OCCASION_REMINDERS, occasionDay, occasionDraft, occasionProblem, planDays, planDraft, planProblem,
  REMINDERS_BY_ITSELF, saveOccasion, savePlan,
  type GiftDraft, type GoodVibesClient, type Occasion, type OccasionDraft, type OccasionGift, type OccasionKind, type OccasionPlan,
  type OccasionReminders, type Occasions, type PlanDraft,
} from '@goodvibes/client-runtime';
import { monthFormat } from '@goodvibes/contracts/month-names';
import { usePlaceState } from '../lib/page-state.ts';
import { isUpToDate, useModuleOff, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { EditableRow, type Edited } from './EditableRow.tsx';
import { COLUMN } from './FormField.tsx';
import { ExpandableText } from './ExpandableText.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

const NONE: Occasions = { occasions: [], plans: [] };
const SMALL = { fontSize: 12 } as const;
/** In an entry whose text is muted. */
const PLAIN = { color: 'var(--text)' } as const;
const KINDS = Object.entries(OCCASION_KINDS) as ReadonlyArray<[OccasionKind, string]>;
const REMINDERS = Object.entries(OCCASION_REMINDERS) as ReadonlyArray<[OccasionReminders, string]>;
const MONTH = monthFormat({ month: 'long' });
const MONTHS = Array.from({ length: 12 }, (_, month) => MONTH.format(new Date(2024, month, 1)));

/** What is typed for a new date and a new plan. */
export interface TypedDates {
  readonly date: OccasionDraft;
  readonly plan: PlanDraft;
}

const Problem = ({ text }: { readonly text: string | undefined }) => (text ? <div className="gv-muted" style={SMALL} role="status">{text}.</div> : null);

const NOTES_CHARS = 400;
const Notes = ({ of, text }: { readonly of: string; readonly text: string | undefined }) => (text
  ? <div style={{ ...SMALL, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}><ExpandableText id={`notes ${of}`} text={text} chars={NOTES_CHARS} /></div>
  : null);

const NotesField = ({ label, value, onChange }: { readonly label: string; readonly value: string; readonly onChange: (notes: string) => void }) => (
  <textarea className="gv-input" rows={2} placeholder="Notes" aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} />
);

function DateFields({ draft, of, onChange }: {
  readonly draft: OccasionDraft;
  /** Which date it is, for who hears the fields read out. */
  readonly of: string;
  readonly onChange: (draft: OccasionDraft) => void;
}) {
  const change = (part: Partial<OccasionDraft>): void => onChange({ ...draft, ...part });
  return (
    <>
      <input className="gv-input" placeholder="Name, such as Birthday of Ann" aria-label={`Name of ${of}`} value={draft.title} onChange={(e) => change({ title: e.target.value })} />
      <div className="gv-row">
        <select className="gv-input" aria-label={`Month of ${of}`} value={draft.month} onChange={(e) => change({ month: e.target.value })}>
          <option value="">Month</option>
          {MONTHS.map((name, at) => <option key={name} value={String(at + 1)}>{name}</option>)}
        </select>
        <input className="gv-input" type="number" min={1} max={31} placeholder="Day" aria-label={`Day of ${of}`} value={draft.day} onChange={(e) => change({ day: e.target.value })} />
      </div>
      <select className="gv-input" aria-label={`Kind of ${of}`} value={draft.kind} onChange={(e) => change({ kind: e.target.value as OccasionKind })}>
        {KINDS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <label style={{ ...SMALL, ...COLUMN }}>
        GoodVibes brings it up
        <select
          className="gv-input"
          aria-label={`When GoodVibes brings up ${of}`}
          value={draft.actionKind ?? ''}
          onChange={(e) => change({ actionKind: (e.target.value || undefined) as OccasionReminders | undefined })}
        >
          {draft.actionKind === undefined && <option value="">{REMINDERS_BY_ITSELF}</option>}
          {REMINDERS.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
      <NotesField label={`Notes on ${of}`} value={draft.notes} onChange={(notes) => change({ notes })} />
    </>
  );
}

function PlanFields({ draft, onChange }: { readonly draft: PlanDraft; readonly onChange: (draft: PlanDraft) => void }) {
  const field = (part: 'title' | 'destination', placeholder: string, label: string) => (
    <input className="gv-input" placeholder={placeholder} aria-label={label} value={draft[part]} onChange={(e) => onChange({ ...draft, [part]: e.target.value })} />
  );
  const day = (part: 'first' | 'last', label: string) => (
    <label style={{ ...SMALL, ...COLUMN, flex: 1, minWidth: 0 }}>
      {label}
      <input className="gv-input" type="date" aria-label={`${label} of the plan`} value={draft[part]} onChange={(e) => onChange({ ...draft, [part]: e.target.value })} />
    </label>
  );
  return (
    <>
      {field('title', 'Name, such as Autumn in Kyoto', 'Name of the plan')}
      <div className="gv-row">
        {day('first', 'First day')}
        {day('last', 'Last day')}
      </div>
      {field('destination', 'Where to', 'Where the plan goes to')}
      <NotesField label="Notes on the plan" value={draft.notes} onChange={(notes) => onChange({ ...draft, notes })} />
    </>
  );
}

function GiftFields({ draft, onChange }: { readonly draft: GiftDraft; readonly onChange: (draft: GiftDraft) => void }) {
  return (
    <>
      <input className="gv-input" placeholder="Gift" aria-label="Gift" value={draft.item} onChange={(e) => onChange({ ...draft, item: e.target.value })} />
      <div className="gv-row">
        <input className="gv-input" type="number" placeholder="Year" aria-label="Year of the gift" value={draft.year} onChange={(e) => onChange({ ...draft, year: e.target.value })} />
        <input
          className="gv-input" type="number" min={0} step="0.01" placeholder="Price in dollars" aria-label="Price of the gift in dollars"
          value={draft.price} onChange={(e) => onChange({ ...draft, price: e.target.value })}
        />
      </div>
      <NotesField label="Notes on the gift" value={draft.notes} onChange={(notes) => onChange({ ...draft, notes })} />
    </>
  );
}

/** What is asked about before it is deleted. */
type Leaving = { readonly date: Occasion } | { readonly plan: OccasionPlan } | { readonly gift: OccasionGift; readonly of: string };

const giftName = ({ item, year }: OccasionGift): string => `${item} (${year})`;

function questionOf(leaving: Leaving): { readonly title: string; readonly message: string } {
  if ('date' in leaving) return { title: 'Delete Date', message: `Delete "${leaving.date.title}" and the gifts noted for it?` };
  if ('plan' in leaving) return { title: 'Delete Plan', message: `Delete "${leaving.plan.title}"?` };
  return { title: 'Delete Gift', message: `Delete "${leaving.gift.item}" from the gifts of ${leaving.gift.year}?` };
}

export function DatesPage({ client, isConnected, changes, unsaved, onNotify, onModuleOff }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  /** Another number whenever a date, a gift or a plan was changed, also by the agent. */
  readonly changes: number | undefined;
  /** Keeps what is typed while the page is not shown. */
  readonly unsaved: RefObject<TypedDates | undefined>;
  readonly onNotify: Notify;
  readonly onModuleOff: () => void;
}) {
  const [{ occasions, plans }, setAll] = useState(NONE);
  const [typed, setTypedState] = useState<TypedDates>(() => unsaved.current ?? { date: NEW_OCCASION, plan: NEW_PLAN });
  const [edited, setEdited] = usePlaceState<Edited<OccasionDraft> | undefined>('typed.dates.edited', undefined);
  const [editedPlan, setEditedPlan] = usePlaceState<Edited<PlanDraft> | undefined>('typed.dates.editedPlan', undefined);
  /** The date whose gifts are open, and those once they were read. */
  const [giftsOf, setGiftsOf] = usePlaceState<string | undefined>('dates.gifts', undefined);
  const [gifts, setGifts] = useState<{ readonly of: string; readonly gifts: readonly OccasionGift[] }>();
  const [gift, setGift] = usePlaceState('typed.dates.gift', newGift);
  const [editedGift, setEditedGift] = usePlaceState<Edited<GiftDraft> | undefined>('typed.dates.editedGift', undefined);
  const [leaving, setLeaving] = useState<Leaving>();
  const { readings, load } = useReadings(client);
  const setTyped = (part: Partial<TypedDates>): void => {
    const next = { ...(unsaved.current ?? typed), ...part };
    unsaved.current = next;
    setTypedState(next);
  };
  /** Empties a form once what stood in it is saved. What was typed there since stays. */
  const emptyOnce = (sent: Partial<TypedDates>): void => {
    const now = unsaved.current ?? typed;
    if (sent.date && sent.date === now.date) setTyped({ date: NEW_OCCASION });
    if (sent.plan && sent.plan === now.plan) setTyped({ plan: NEW_PLAN });
  };
  const { run } = useClientCalls(client, onNotify, () => {
    setAll(NONE);
    unsaved.current = undefined;
    setTypedState({ date: NEW_OCCASION, plan: NEW_PLAN });
    setEdited(undefined);
    setEditedPlan(undefined);
    setGiftsOf(undefined);
    setEditedGift(undefined);
    setLeaving(undefined);
  });

  const readDates = (why?: WhyRead): Promise<void> => load('dates', async (from, isNewest) => {
    const now = await loadOccasions(from);
    if (!isNewest()) return false;
    setAll(now);
    return true;
  }, why);
  const readGifts = (of: string, why?: WhyRead): Promise<void> => load(`gifts ${of}`, async (from, isNewest) => {
    const now = await loadGifts(from, of);
    if (!isNewest()) return false;
    setGifts({ of, gifts: now });
    return true;
  }, why);
  useReadingByItself(client, isConnected, changes, (why) => {
    void readDates(why);
    if (giftsOf) void readGifts(giftsOf, why);
  });
  useModuleOff(readings['dates'], onModuleOff);

  /** Does something with the dates and reads them again. */
  const change = async (ask: (c: GoodVibesClient) => Promise<unknown>, said: string, use?: () => void): Promise<void> => {
    await run(ask, async () => {
      use?.();
      await readDates({ isByPerson: true, isChanged: true });
      onNotify(said, 'success');
    });
  };

  /** The same for the gifts of a date. */
  const changeGifts = async (of: string, ask: (c: GoodVibesClient) => Promise<unknown>, said: string, use?: () => void): Promise<void> => {
    await run(ask, async () => {
      use?.();
      await readGifts(of, { isByPerson: true, isChanged: true });
      onNotify(said, 'success');
    });
  };
  const deleteIt = (what: Leaving): void => {
    if ('date' in what) void change((c) => c.call('occasions.delete', { id: what.date.id }), `Deleted ${what.date.title}`);
    else if ('plan' in what) void change((c) => deletePlan(c, what.plan), `Deleted ${what.plan.title}`);
    else void changeGifts(what.of, (c) => deleteGift(c, what.gift), `Deleted ${what.gift.item}`);
  };

  const dateProblem = occasionProblem(typed.date);
  const newPlanProblem = planProblem(typed.plan);
  const newGiftProblem = giftProblem(gift);
  const question = leaving && questionOf(leaving);

  const giftRow = (date: Occasion, one: OccasionGift) => {
    const { id, item, year, notes } = one;
    const draft = editedGift?.id === id ? editedGift.draft : undefined;
    const problem = draft && giftProblem(draft);
    return (
      <EditableRow
        key={id}
        id={id}
        name={giftName(one)}
        form={draft && (
          <>
            <GiftFields draft={draft} onChange={(next) => setEditedGift({ id, draft: next })} />
            <Problem text={problem} />
          </>
        )}
        isProblem={problem !== undefined}
        onEdit={() => setEditedGift(draft ? undefined : { id, draft: giftDraft(one) })}
        onSave={() => draft && void changeGifts(
          date.id, (c) => changeGift(c, one, draft), `Changed ${draft.item.trim()}`, () => setEditedGift((now) => (now?.draft === draft ? undefined : now)),
        )}
        onDelete={() => setLeaving({ gift: one, of: date.id })}
      >
        <span className="gv-pill">{year}</span> <span style={PLAIN}>{[item, giftPrice(one)].filter(Boolean).join(', ')}</span>
        <Notes of={id} text={notes} />
      </EditableRow>
    );
  };

  const giftsPanel = (date: Occasion) => {
    const reading = readings[`gifts ${date.id}`];
    const known = gifts?.of === date.id ? gifts.gifts : [];
    return (
      <div className="gv-dest-stack" style={{ gap: 6, marginTop: 4 }}>
        <LoadStatusLine reading={reading} what="The gifts" onLoad={() => void readGifts(date.id, { isByPerson: true })} />
        {isUpToDate(reading) && known.length === 0 && <div className="gv-muted" style={SMALL}>No gifts noted yet.</div>}
        {known.map((one) => giftRow(date, one))}
        <GiftFields draft={gift} onChange={setGift} />
        <Problem text={gift.item.trim() ? newGiftProblem : undefined} />
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={newGiftProblem !== undefined}
          onClick={() => void changeGifts(
            date.id, (c) => addGift(c, date.id, gift), `Noted ${gift.item.trim()}`, () => setGift((now) => (now === gift ? newGift() : now)),
          )}
        >
          Add Gift
        </button>
      </div>
    );
  };

  const planRow = (plan: OccasionPlan) => {
    const { id, title, destination, notes } = plan;
    const draft = editedPlan?.id === id ? editedPlan.draft : undefined;
    const problem = draft && planProblem(draft);
    return (
      <EditableRow
        key={id}
        id={id}
        name={title}
        form={draft && (
          <>
            <PlanFields draft={draft} onChange={(next) => setEditedPlan({ id, draft: next })} />
            <Problem text={problem} />
          </>
        )}
        isProblem={problem !== undefined}
        onEdit={() => setEditedPlan(draft ? undefined : { id, draft: planDraft(plan) })}
        onSave={() => draft && void change(
          (c) => changePlan(c, plan, draft), `Changed ${draft.title.trim()}`, () => setEditedPlan((now) => (now?.draft === draft ? undefined : now)),
        )}
        onDelete={() => setLeaving({ plan })}
      >
        <strong style={PLAIN}>{title}</strong>
        <div>{[planDays(plan), destination].filter(Boolean).join(' · ')}</div>
        <Notes of={id} text={notes} />
      </EditableRow>
    );
  };

  return (
    <>
      <LoadStatusLine reading={readings['dates']} what="The dates" onLoad={() => void readDates({ isByPerson: true })} />
      <div className="gv-dest-grid">
        <div className="gv-card">
          <strong>New Date</strong>
          <DateFields draft={typed.date} of="the new date" onChange={(date) => setTyped({ date })} />
          <Problem text={typed.date.title.trim() ? dateProblem : undefined} />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={dateProblem !== undefined}
            onClick={() => void change((c) => saveOccasion(c, typed.date), `Added ${typed.date.title.trim()}`, () => emptyOnce({ date: typed.date }))}
          >
            Add Date
          </button>

          <div className="gv-section-label">New Plan</div>
          <PlanFields draft={typed.plan} onChange={(plan) => setTyped({ plan })} />
          <Problem text={typed.plan.title.trim() ? newPlanProblem : undefined} />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={newPlanProblem !== undefined}
            onClick={() => void change((c) => savePlan(c, typed.plan), `Added ${typed.plan.title.trim()}`, () => emptyOnce({ plan: typed.plan }))}
          >
            Add Plan
          </button>
        </div>

        <div className="gv-card">
          <strong>Dates</strong>
          {isUpToDate(readings['dates']) && occasions.length === 0 && (
            <div className="gv-muted" style={SMALL}>Birthdays and other dates GoodVibes should remind you of stand here.</div>
          )}
          {comingOccasions(occasions, new Date()).map((date) => {
            const draft = edited?.id === date.id ? edited.draft : undefined;
            const problem = draft && occasionProblem(draft);
            return (
              <div key={date.id} className="gv-card" data-row={date.id} style={{ padding: 8, gap: 6 }}>
                <div>
                  <strong>{date.title}</strong>
                  <div className="gv-muted" style={SMALL}>{occasionDay(date)} · {OCCASION_KINDS[date.kind]}</div>
                  <div className="gv-muted" style={SMALL}>GoodVibes brings it up: {OCCASION_REMINDERS[date.actionKind].toLowerCase()}</div>
                  <Notes of={date.id} text={date.notes} />
                </div>
                <div className="gv-row-wrap">
                  <button
                    type="button"
                    className={`gv-btn ${draft ? 'gv-btn-accent' : ''}`}
                    aria-label={`Edit ${date.title}`}
                    aria-expanded={draft !== undefined}
                    onClick={() => setEdited(draft ? undefined : { id: date.id, draft: occasionDraft(date) })}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className={`gv-btn ${giftsOf === date.id ? 'gv-btn-accent' : ''}`}
                    aria-label={`Gifts for ${date.title}`}
                    aria-expanded={giftsOf === date.id}
                    onClick={() => {
                      const isOpen = giftsOf === date.id;
                      setGiftsOf(isOpen ? undefined : date.id);
                      setGift(newGift());
                      setEditedGift(undefined);
                      if (!isOpen) void readGifts(date.id, { isByPerson: true });
                    }}
                  >
                    Gifts
                  </button>
                  <button type="button" className="gv-icon-btn" aria-label={`Delete ${date.title}`} onClick={() => setLeaving({ date })}><Trash2 size={12} /></button>
                </div>
                {draft && (
                  <div className="gv-dest-stack" style={{ gap: 6 }}>
                    <DateFields draft={draft} of={date.title} onChange={(next) => setEdited({ id: date.id, draft: next })} />
                    <Problem text={problem} />
                    <div className="gv-row-wrap">
                      <button
                        type="button"
                        className="gv-btn gv-btn-accent"
                        disabled={problem !== undefined}
                        onClick={() => void change((c) => saveOccasion(c, draft, date.id), `Changed ${draft.title.trim()}`, () => setEdited((now) => (now?.draft === draft ? undefined : now)))}
                      >
                        Save Changes
                      </button>
                      <button type="button" className="gv-btn" onClick={() => setEdited(undefined)}>Cancel</button>
                    </div>
                  </div>
                )}
                {giftsOf === date.id && giftsPanel(date)}
              </div>
            );
          })}

          {plans.length > 0 && <div className="gv-section-label">Plans</div>}
          {plans.map(planRow)}
        </div>
      </div>
      {question && leaving && (
        <ConfirmDialog
          open
          danger
          title={`${question.title}?`}
          message={question.message}
          confirmLabel={question.title}
          onCancel={() => setLeaving(undefined)}
          onConfirm={() => {
            setLeaving(undefined);
            deleteIt(leaving);
          }}
        />
      )}
    </>
  );
}
