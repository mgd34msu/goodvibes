/** Where the things the agent buys are sent, and the user's limits for shops: each with a form for a new one, and a way to change and delete those there are. */
import type { ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import {
  ABOUT_LIMITS, ADDRESS_FIELDS, addressDraft, addressProblem, addressText, cardName, limitDraft, limitProblem, limitText,
  type AddressDraft, type LimitDraft, type ShippingAddress, type ShopLimit,
} from '@goodvibes/client-runtime';
import { countOf } from '../lib/readings.ts';
import { Field } from './FormField.tsx';

/** One that is being changed, with what is typed for it. */
export interface Edited<Draft> {
  readonly id: string;
  readonly draft: Draft;
}

/** What is typed stays with the page, which is there also while another tab is shown. */
interface Entries<Entry, Draft> {
  readonly entries: readonly Entry[];
  readonly typed: Draft;
  readonly edited: Edited<Draft> | undefined;
  readonly onTyped: (draft: Draft) => void;
  readonly onEdited: (edited: Edited<Draft> | undefined) => void;
  /** Without an id it is a new one. */
  readonly onSave: (draft: Draft, id?: string) => void;
  readonly onDelete: (entry: Entry) => void;
}

function EntryRow({ id, name, form, isProblem, onEdit, onSave, onDelete, children }: {
  readonly id: string;
  /** What it is, for who hears the buttons read out. */
  readonly name: string;
  /** Its fields, while it is being changed. */
  readonly form: ReactNode;
  readonly isProblem: boolean;
  /** Opens the fields, and closes them again. */
  readonly onEdit: () => void;
  readonly onSave: () => void;
  readonly onDelete: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div className="gv-dest-stack" data-row={id} style={{ gap: 6 }}>
      <div className="gv-row-between">
        <div className="gv-muted" style={{ fontSize: 12, minWidth: 0, overflowWrap: 'anywhere' }}>{children}</div>
        <div className="gv-row">
          <button type="button" className={`gv-btn ${form ? 'gv-btn-accent' : ''}`} aria-label={`Edit ${name}`} aria-expanded={Boolean(form)} onClick={onEdit}>Edit</button>
          <button type="button" className="gv-icon-btn" aria-label={`Delete ${name}`} onClick={onDelete}><Trash2 size={12} /></button>
        </div>
      </div>
      {form && (
        <div role="group" aria-label={`Change ${name}`} className="gv-dest-stack" style={{ gap: 8 }}>
          {form}
          <div className="gv-row-wrap">
            <button type="button" className="gv-btn gv-btn-accent" disabled={isProblem} onClick={onSave}>Save Changes</button>
            <button type="button" className="gv-btn" onClick={onEdit}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

function AddressFields({ draft, onChange }: { readonly draft: AddressDraft; readonly onChange: (draft: AddressDraft) => void }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', alignItems: 'end', gap: 8 }}>
      {ADDRESS_FIELDS.map(({ name, label, example, isOptional }) => (
        <Field key={name} label={`${label}${isOptional ? ' (optional)' : ''}`}>
          <input className="gv-input" placeholder={example} value={draft[name]} onChange={(e) => onChange({ ...draft, [name]: e.target.value })} />
        </Field>
      ))}
    </div>
  );
}

export function ShippingAddresses({ entries, typed, edited, onTyped, onEdited, onSave, onDelete }: Entries<ShippingAddress, AddressDraft>) {
  return (
    <>
      <div className="gv-section-label">Shipping Addresses{countOf(entries.length)}</div>
      <AddressFields draft={typed} onChange={onTyped} />
      <button type="button" className="gv-btn" disabled={addressProblem(typed) !== undefined} onClick={() => onSave(typed)}>Add Shipping Address</button>
      {entries.map((address) => {
        const { id, label } = address;
        const draft = edited?.id === id ? edited.draft : undefined;
        return (
          <EntryRow
            key={id}
            id={id}
            name={`the address ${label}`}
            form={draft && <AddressFields draft={draft} onChange={(next) => onEdited({ id, draft: next })} />}
            isProblem={!draft || addressProblem(draft) !== undefined}
            onEdit={() => onEdited(draft ? undefined : { id, draft: addressDraft(address) })}
            onSave={() => draft && onSave(draft, id)}
            onDelete={() => onDelete(address)}
          >
            <strong>{label}</strong>: {addressText(address)}
          </EntryRow>
        );
      })}
    </>
  );
}

interface Card {
  readonly id: string;
  readonly label: string;
  readonly last4: string;
}

function LimitFields({ draft, cards, onChange, children }: {
  readonly draft: LimitDraft;
  readonly cards: readonly Card[];
  readonly onChange: (draft: LimitDraft) => void;
  /** What stands beside the fields. */
  readonly children?: ReactNode;
}) {
  return (
    <div className="gv-row-wrap" style={{ alignItems: 'flex-end' }}>
      <div style={{ flex: '1 1 250px', minWidth: 0 }}>
        <Field label="Address of the shop"><input className="gv-input" placeholder="Such as shop.example.com" value={draft.shop} onChange={(e) => onChange({ ...draft, shop: e.target.value })} /></Field>
      </div>
      <Field label="Most in dollars"><input className="gv-input" type="number" min={1} style={{ width: 120 }} value={draft.most} onChange={(e) => onChange({ ...draft, most: e.target.value })} /></Field>
      <select className="gv-select" aria-label="Card" value={draft.cardId} onChange={(e) => onChange({ ...draft, cardId: e.target.value })}>
        <option value="">Choose the card…</option>
        {cards.map((card) => <option key={card.id} value={card.id}>{cardName(card)}</option>)}
      </select>
      {children}
    </div>
  );
}

export function ShopLimits({ cards, entries, typed, edited, onTyped, onEdited, onSave, onDelete }: Entries<ShopLimit, LimitDraft> & { readonly cards: readonly Card[] }) {
  return (
    <>
      <div className="gv-section-label">Limits for Shops{countOf(entries.length)}</div>
      <div className="gv-muted" style={{ fontSize: 12 }}>{ABOUT_LIMITS}</div>
      <LimitFields draft={typed} cards={cards} onChange={onTyped}>
        <button type="button" className="gv-btn" disabled={limitProblem(typed) !== undefined} onClick={() => onSave(typed)}>Add Limit</button>
      </LimitFields>
      {entries.map((limit) => {
        const { id, merchantPattern, profileId } = limit;
        const draft = edited?.id === id ? edited.draft : undefined;
        const card = cards.find((one) => one.id === profileId);
        return (
          <EntryRow
            key={id}
            id={id}
            name={`the limit for ${merchantPattern}`}
            form={draft && <LimitFields draft={draft} cards={cards} onChange={(next) => onEdited({ id, draft: next })} />}
            isProblem={!draft || limitProblem(draft) !== undefined}
            onEdit={() => onEdited(draft ? undefined : { id, draft: limitDraft(limit) })}
            onSave={() => draft && onSave(draft, id)}
            onDelete={() => onDelete(limit)}
          >
            <code>{merchantPattern}</code>: {limitText(limit)}{card && ` with ${cardName(card)}`}
          </EntryRow>
        );
      })}
    </>
  );
}
