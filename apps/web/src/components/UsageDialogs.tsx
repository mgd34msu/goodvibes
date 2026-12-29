import { useEffect, useRef, useState, type ReactNode } from 'react';
import { X } from 'lucide-react';
import {
  countUsageModel, draftedUsagePrice, lacksUsagePrices, loadUsagePrices, NO_USAGE_PRICES, saveUsagePrice, usageKinds, usageListedPrice,
  usageModelFacts, usageModelName, usageOfModel, usagePriceDraft, usageShare, usageSpeeds, usageTokens, USAGE_PRICE_WAY_NAMES, USAGE_RATE_FIELDS,
  type JoinedUsage, type KnownUsagePrices, type UsageFact, type UsageMachine, type UsageMeasure, type UsagePart, type UsagePriceDraft, type UsageSaving,
} from '@goodvibes/client-runtime/usage-history';
import type { UsageFigures } from '@goodvibes/contracts/usage';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { UsageChart, type ChartProgram } from './UsageChart.tsx';

function Dialog({ title, layer, onClose, children }: {
  readonly title: string;
  readonly layer?: 'confirm' | undefined;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, layer, onEscape: onClose });
  return renderInModalPortal(
    <div ref={backdropRef} className={`gv-modal-backdrop ${layer === 'confirm' ? 'gv-modal-layer-confirm' : ''}`} onClick={onClose}>
      <div
        ref={dialogRef} tabIndex={-1} className="gv-modal gv-usage gv-usage-dialog" role="dialog" aria-modal="true" aria-label={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="gv-row-between">
          <h3 className="gv-usage-wrap">{title}</h3>
          <button type="button" className="gv-icon-btn" aria-label="Close" onClick={onClose}><X size={15} /></button>
        </div>
        {children}
      </div>
    </div>,
    portalTarget,
  );
}

/** Parts of a whole, each named, with a bar for its share. */
export function Breakdown({ parts }: { readonly parts: readonly UsagePart[] }) {
  const whole = parts.reduce((sum, { amount }) => sum + amount, 0);
  return (
    <div className="gv-usage-breakdown">
      {parts.map(({ name, amount, text, remark }) => (
        <div key={name}>
          <div className="gv-row-between"><span>{name}</span><span><strong>{text}</strong> <span className="gv-muted">{usageShare(amount, whole)}</span></span></div>
          <div className="gv-usage-bar"><div style={{ width: `${whole > 0 ? amount / whole * 100 : 0}%` }} /></div>
          {remark && <div className="gv-muted gv-usage-small">{remark}</div>}
        </div>
      ))}
    </div>
  );
}

export function Facts({ label, facts }: { readonly label: string; readonly facts: readonly UsageFact[] }) {
  return (
    <section className="gv-usage-tiles" aria-label={label}>
      {facts.map(({ name, value, remark }) => (
        <div key={name} className="gv-kpi">
          <span>{name}</span>
          <strong>{value}</strong>
          {remark && <span>{remark}</span>}
        </div>
      ))}
    </section>
  );
}

export function UsageModelDialog(props: {
  readonly usage: JoinedUsage;
  readonly model: string;
  readonly measure: UsageMeasure;
  readonly hidden: ReadonlySet<string>;
  readonly programs: readonly ChartProgram[];
  /** What everything on the page used. */
  readonly whole: UsageFigures;
  readonly machines: readonly UsageMachine[];
  readonly onSetPrice: () => void;
  readonly onLeftOut: () => void;
  readonly onError: (message: string) => void;
  readonly onClose: () => void;
}) {
  const { usage, model, measure, hidden, programs, whole, machines, onSetPrice, onLeftOut, onError, onClose } = props;
  const { figures, slots, speeds } = usageOfModel(usage, model, hidden);
  /** Without any price, a chart of the cost would be empty. */
  const shown = figures.unpriced === figures.requests ? 'tokens' : measure;
  const bySpeed = usageSpeeds(shown, speeds);
  const used = programs.filter(({ program }) => slots.some(({ byProgram }) => byProgram.has(program)));

  const leaveOut = async (): Promise<void> => {
    const saving = await countUsageModel(machines.filter(({ isReachable }) => isReachable), model, false);
    const wrong = [...saving.values()].find((error) => error !== undefined);
    if (wrong) onError(`${model} still counts on some machines: ${wrong}`);
    onLeftOut();
  };

  return (
    <Dialog title={usageModelName(model)} onClose={onClose}>
      <div className="gv-usage-dialog-body">
        <div className="gv-muted">Used by {used.map(({ name }) => name).join(', ')}</div>
        <Facts label="Figures" facts={usageModelFacts(figures, whole)} />
        {figures.unpricedTokens > 0 && (
          <div className="gv-banner-warn gv-row-between">
            <span>{usageTokens(figures.unpricedTokens)} of its tokens have no known price, so they are missing in the cost.</span>
            {model && <button type="button" className="gv-btn" onClick={onSetPrice}>Set a price</button>}
          </div>
        )}
        <strong>{shown === 'cost' ? 'Cost' : 'Tokens'} by {usage.request.by}</strong>
        <UsageChart measure={shown} request={usage.request} slots={slots} programs={programs} />
        <strong>By kind</strong>
        <Breakdown parts={usageKinds(shown, figures)} />
        {bySpeed.length > 0 && <><strong>By speed</strong><Breakdown parts={bySpeed} /></>}
        {model && (
          <div className="gv-row-wrap">
            {figures.unpricedTokens === 0 && <button type="button" className="gv-btn" onClick={onSetPrice}>Change its price</button>}
            <button type="button" className="gv-btn" onClick={() => void leaveOut()}>Leave it out of all figures</button>
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** What a model costs, on one or several machines. */
export function UsagePriceDialog(props: {
  readonly machines: readonly UsageMachine[];
  readonly model?: string | undefined;
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  const { machines, onSaved, onClose } = props;
  const [known, setKnown] = useState<KnownUsagePrices>();
  const [model, setModel] = useState(props.model ?? '');
  const [draft, setDraft] = useState<UsagePriceDraft>(() => usagePriceDraft(NO_USAGE_PRICES, ''));
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(machines.filter(({ isReachable }) => isReachable).map(({ id }) => id)));
  const [saving, setSaving] = useState<UsageSaving>();
  const [isSaving, setIsSaving] = useState(false);
  /** Whether something in `draft` was typed or chosen here. */
  const [isChanged, setIsChanged] = useState(false);
  const connections = machines.map(({ id, connection, isReachable }) => `${id} ${connection} ${isReachable}`).join('\n');

  // What could not be asked is asked when its connection is back.
  useEffect(() => {
    if (!lacksUsagePrices(known)) return undefined;
    let isGone = false;
    void loadUsagePrices(machines).then((prices) => {
      if (!isGone) setKnown((before) => before && prices.models.length < before.models.length ? before : prices);
    });
    return () => { isGone = true; };
  }, [connections]);

  useEffect(() => {
    if (known && !isChanged) setDraft(usagePriceDraft(known, model));
  }, [model, known]);

  const { models, own } = known ?? NO_USAGE_PRICES;
  const chooseModel = (name: string): void => {
    setModel(name);
    setIsChanged(false);
    setSaving(undefined);
  };
  const change = (changed: Partial<UsagePriceDraft>): void => {
    setIsChanged(true);
    setDraft((before) => ({ ...before, ...changed }));
  };
  const drafted = draftedUsagePrice(draft, model);
  const failed = machines.filter(({ id }) => saving?.get(id) !== undefined);
  /** With one machine nothing is asked about where it is saved. */
  const savedOn = machines.length > 1 ? machines.filter(({ id }) => chosen.has(id)) : machines;
  const listedPrice = known && usageListedPrice(known, model);

  const save = async (): Promise<void> => {
    if ('lacks' in drafted) return;
    setIsSaving(true);
    const now = await saveUsagePrice(failed.length > 0 ? failed : savedOn, model, drafted.price);
    const together = new Map([...saving ?? [], ...now]);
    setIsSaving(false);
    setSaving(together);
    onSaved();
    if ([...together.values()].every((error) => error === undefined)) onClose();
  };

  return (
    <Dialog title="Price of a model" layer="confirm" onClose={onClose}>
      <div className="gv-usage-dialog-body">
        <label className="gv-usage-field">
          Model
          <select className="gv-select" value={model} onChange={(event) => chooseModel(event.target.value)}>
            {!models.includes(model) && <option value={model}>{model || (known ? 'Choose a model' : 'Loading…')}</option>}
            {models.map((name) => <option key={name} value={name}>{name}{own.has(name) ? ' (your price)' : ''}</option>)}
          </select>
        </label>
        {listedPrice && <div className="gv-usage-small gv-muted">{listedPrice}</div>}
        <fieldset className="gv-usage-ways" disabled={model === '' || !known}>
          <legend className="gv-usage-hidden">Which price counts</legend>
          <label className="gv-check-label">
            <input type="radio" name="usage-price" checked={draft.way === 'list'} onChange={() => change({ way: 'list' })} /> {USAGE_PRICE_WAY_NAMES.list}
          </label>
          <label className="gv-check-label">
            <input type="radio" name="usage-price" checked={draft.way === 'rates'} onChange={() => change({ way: 'rates' })} /> {USAGE_PRICE_WAY_NAMES.rates}
          </label>
          {draft.way === 'rates' && (
            <div className="gv-usage-rates">
              {USAGE_RATE_FIELDS.map(({ key, name, isNeeded }) => (
                <label key={key} className="gv-usage-field">
                  {name}
                  <input
                    className="gv-input" inputMode="decimal" value={draft.rates[key]} placeholder={isNeeded ? '' : 'like input'}
                    onChange={(event) => change({ rates: { ...draft.rates, [key]: event.target.value } })}
                  />
                </label>
              ))}
            </div>
          )}
          <label className="gv-check-label">
            <input type="radio" name="usage-price" checked={draft.way === 'sameAs'} onChange={() => change({ way: 'sameAs' })} /> {USAGE_PRICE_WAY_NAMES.sameAs}
          </label>
          {draft.way === 'sameAs' && (
            <label className="gv-usage-field">
              Name of the other model
              <input className="gv-input" list="usage-models" value={draft.sameAs} onChange={(event) => change({ sameAs: event.target.value })} />
              <datalist id="usage-models">{models.filter((name) => name !== model).map((name) => <option key={name} value={name} />)}</datalist>
            </label>
          )}
        </fieldset>
        {machines.length > 1 && (
          <fieldset className="gv-usage-ways">
            <legend>Save it on</legend>
            {machines.map(({ id, name, isReachable }) => (
              <label key={id} className="gv-check-label">
                <input
                  type="checkbox" checked={chosen.has(id)} disabled={!isReachable}
                  onChange={() => setChosen((before) => new Set(before.has(id) ? [...before].filter((other) => other !== id) : [...before, id]))}
                />
                {name}{isReachable ? saving?.has(id) && saving.get(id) === undefined ? ': saved' : '' : ': no connection'}
              </label>
            ))}
          </fieldset>
        )}
        {failed.map(({ id, name }) => <div key={id} className="gv-text-danger" role="alert">Not saved on {name}: {saving?.get(id)}</div>)}
        <div className="gv-row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="gv-btn" onClick={onClose}>{saving ? 'Close' : 'Cancel'}</button>
          <button
            type="button" className="gv-btn gv-btn-accent" title={'lacks' in drafted ? drafted.lacks : undefined}
            disabled={'lacks' in drafted || !known || savedOn.length === 0 || isSaving} onClick={() => void save()}
          >
            {isSaving ? 'Saving…' : failed.length > 0 ? 'Try again' : 'Save'}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
