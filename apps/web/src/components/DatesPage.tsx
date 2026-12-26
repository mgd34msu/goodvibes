/** Dates to remember, the gifts there were for them, and plans. */
import { useEffect, useState, type RefObject } from 'react';
import { Trash2 } from 'lucide-react';
import {
  addGift, comingOccasions, giftProblem, giftText, loadGifts, loadOccasions, NEW_OCCASION, NEW_PLAN, newGift, OCCASION_KINDS, OCCASION_REMINDERS,
  occasionDay, occasionDraft, occasionProblem, planDays, planProblem, REMINDERS_BY_ITSELF, saveOccasion, savePlan,
  type GoodVibesClient, type Occasion, type OccasionDraft, type OccasionGift, type OccasionKind, type OccasionPlan, type OccasionReminders,
  type Occasions, type PlanDraft,
} from '@goodvibes/client-runtime';
import { usePlaceState } from '../lib/page-place.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { useClientCalls, type Notify } from '../lib/use-client-calls.ts';
import { COLUMN } from './FormField.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { ReadingLine } from './ReadingLine.tsx';

const NONE: Occasions = { occasions: [], plans: [] };
const SMALL = { fontSize: 12 } as const;
const KINDS = Object.entries(OCCASION_KINDS) as ReadonlyArray<[OccasionKind, string]>;
const REMINDERS = Object.entries(OCCASION_REMINDERS) as ReadonlyArray<[OccasionReminders, string]>;
const MONTHS = Array.from({ length: 12 }, (_, month) => new Date(2024, month, 1).toLocaleDateString(undefined, { month: 'long' }));

/** What is typed for a new date and a new plan. */
export interface TypedDates {
  readonly date: OccasionDraft;
  readonly plan: PlanDraft;
}

const Problem = ({ text }: { readonly text: string | undefined }) => (text ? <div className="gv-muted" style={SMALL} role="status">{text}.</div> : null);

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
      <input className="gv-input" placeholder="Notes" aria-label={`Notes on ${of}`} value={draft.notes} onChange={(e) => change({ notes: e.target.value })} />
    </>
  );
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
  const [edited, setEdited] = usePlaceState<{ readonly id: string; readonly draft: OccasionDraft } | undefined>('typed.dates.edited', undefined);
  /** The date whose gifts are open, and those once they were read. */
  const [giftsOf, setGiftsOf] = usePlaceState<string | undefined>('dates.gifts', undefined);
  const [gifts, setGifts] = useState<{ readonly of: string; readonly gifts: readonly OccasionGift[] }>();
  const [gift, setGift] = usePlaceState('typed.dates.gift', newGift);
  const [leaving, setLeaving] = useState<{ readonly date: Occasion } | { readonly plan: OccasionPlan }>();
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
    setGiftsOf(undefined);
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
  const { isOff } = readings['dates'] ?? {};
  useEffect(() => {
    if (isOff) onModuleOff();
  }, [isOff]);

  /** Does something with the dates and reads them again. */
  const change = async (ask: (c: GoodVibesClient) => Promise<unknown>, said: string, use?: () => void): Promise<void> => {
    await run(ask, async () => {
      use?.();
      await readDates({ isByPerson: true, isChanged: true });
      onNotify(said, 'success');
    });
  };

  const dateProblem = occasionProblem(typed.date);
  const newPlanProblem = planProblem(typed.plan);
  const newGiftProblem = giftProblem(gift);
  const planField = (part: keyof PlanDraft, placeholder: string, label: string) => (
    <input className="gv-input" placeholder={placeholder} aria-label={label} value={typed.plan[part]} onChange={(e) => setTyped({ plan: { ...typed.plan, [part]: e.target.value } })} />
  );
  const planDate = (part: 'first' | 'last', label: string) => (
    <label style={{ ...SMALL, ...COLUMN, flex: 1, minWidth: 0 }}>
      {label}
      <input className="gv-input" type="date" aria-label={`${label} of the plan`} value={typed.plan[part]} onChange={(e) => setTyped({ plan: { ...typed.plan, [part]: e.target.value } })} />
    </label>
  );

  const giftsPanel = (date: Occasion) => {
    const reading = readings[`gifts ${date.id}`];
    const known = gifts?.of === date.id ? gifts.gifts : [];
    return (
      <div className="gv-dest-stack" style={{ gap: 6, marginTop: 4 }}>
        <ReadingLine reading={reading} what="The gifts" onLoad={() => void readGifts(date.id, { isByPerson: true })} />
        {reading?.isShown && known.length === 0 && <div className="gv-muted" style={SMALL}>No gifts noted yet.</div>}
        {known.map((g) => <div key={g.id} style={SMALL}><span className="gv-pill">{g.year}</span> {giftText(g)}</div>)}
        <input className="gv-input" placeholder="Gift" aria-label="Gift" value={gift.item} onChange={(e) => setGift({ ...gift, item: e.target.value })} />
        <div className="gv-row">
          <input className="gv-input" type="number" placeholder="Year" aria-label="Year of the gift" value={gift.year} onChange={(e) => setGift({ ...gift, year: e.target.value })} />
          <input
            className="gv-input" type="number" min={0} step="0.01" placeholder="Price in dollars" aria-label="Price of the gift in dollars"
            value={gift.price} onChange={(e) => setGift({ ...gift, price: e.target.value })}
          />
        </div>
        <input className="gv-input" placeholder="Notes" aria-label="Notes on the gift" value={gift.notes} onChange={(e) => setGift({ ...gift, notes: e.target.value })} />
        <Problem text={gift.item.trim() ? newGiftProblem : undefined} />
        <button
          type="button"
          className="gv-btn gv-btn-accent"
          disabled={newGiftProblem !== undefined}
          onClick={() => void run((c) => addGift(c, date.id, gift), async () => {
            setGift((now) => (now === gift ? newGift() : now));
            await readGifts(date.id, { isByPerson: true, isChanged: true });
            onNotify(`Noted ${gift.item.trim()}`, 'success');
          })}
        >
          Add Gift
        </button>
      </div>
    );
  };

  return (
    <>
      <ReadingLine reading={readings['dates']} what="The dates" onLoad={() => void readDates({ isByPerson: true })} />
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
          {planField('title', 'Name, such as Autumn in Kyoto', 'Name of the plan')}
          <div className="gv-row">
            {planDate('first', 'First day')}
            {planDate('last', 'Last day')}
          </div>
          {planField('destination', 'Where to', 'Where the plan goes to')}
          {planField('notes', 'Notes', 'Notes on the plan')}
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
          {readings['dates']?.isShown && occasions.length === 0 && (
            <div className="gv-muted" style={SMALL}>Birthdays and other dates GoodVibes should remind you of stand here.</div>
          )}
          {comingOccasions(occasions, new Date()).map((date) => {
            const draft = edited?.id === date.id ? edited.draft : undefined;
            const problem = draft && occasionProblem(draft);
            return (
              <div key={date.id} className="gv-card" style={{ padding: 8, gap: 6 }}>
                <div>
                  <strong>{date.title}</strong>
                  <div className="gv-muted" style={SMALL}>{occasionDay(date)} · {OCCASION_KINDS[date.kind]}</div>
                  <div className="gv-muted" style={SMALL}>GoodVibes brings it up: {OCCASION_REMINDERS[date.actionKind].toLowerCase()}</div>
                  {date.notes && <div style={{ ...SMALL, overflowWrap: 'anywhere' }}>{date.notes}</div>}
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
          {plans.map((plan) => (
            <div key={plan.id} className="gv-row-between" style={{ ...SMALL, gap: 6 }}>
              <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <strong>{plan.title}</strong>
                <div className="gv-muted">{[planDays(plan), plan.destination, plan.notes].filter(Boolean).join(' · ')}</div>
              </div>
              <button type="button" className="gv-icon-btn" aria-label={`Delete ${plan.title}`} onClick={() => setLeaving({ plan })}><Trash2 size={12} /></button>
            </div>
          ))}
        </div>
      </div>
      {leaving && (
        <ConfirmDialog
          open
          danger
          title={'date' in leaving ? 'Delete Date?' : 'Delete Plan?'}
          message={'date' in leaving ? `Delete "${leaving.date.title}" and the gifts noted for it?` : `Delete "${leaving.plan.title}"?`}
          confirmLabel={'date' in leaving ? 'Delete Date' : 'Delete Plan'}
          onCancel={() => setLeaving(undefined)}
          onConfirm={() => {
            setLeaving(undefined);
            if ('date' in leaving) void change((c) => c.call('occasions.delete', { id: leaving.date.id }), `Deleted ${leaving.date.title}`);
            else void change((c) => c.call('occasions.plans.delete', { id: leaving.plan.id }), `Deleted ${leaving.plan.title}`);
          }}
        />
      )}
    </>
  );
}
