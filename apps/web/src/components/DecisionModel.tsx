/** The decision model in the settings: where it is, its key, and what is asked when it does not answer. */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Plus, PlugZap, Trash2 } from 'lucide-react';
import { loadDecisionModel, saveDecisionModel, testDecisionModel, type GoodVibesClient, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { ConnectionTest } from '@goodvibes/contracts/connections';
import {
  DECISION_FORMAT_HELP,
  DECISION_FORMAT_NAMES,
  DECISION_FORMATS,
  decisionKeyOf,
  noDecisionKeyLine,
  type DecisionModelSettings,
  type DecisionTarget,
  type DecisionTargetInput,
} from '@goodvibes/contracts/decision-model';
import { useRowKeys } from '../lib/row-keys.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { AS_TYPED, Field, KeyField, WARNING } from './FormField.tsx';

interface Draft extends DecisionTarget {
  readonly key: string;
  readonly isKeyRemoved: boolean;
}

type Change = Partial<Draft>;

/** What was typed and not saved yet. What is missing is as the service has it. */
interface Typed {
  readonly main?: Change | undefined;
  readonly lowStakes?: Change | undefined;
  readonly fallbacks?: readonly Draft[] | undefined;
}

const NOTHING_TYPED: Typed = {};

const draftOf = (target: DecisionTarget, change?: Change): Draft => ({ ...target, key: '', isKeyRemoved: false, ...change });

const inputOf = ({ address, model, format, key, isKeyRemoved }: Draft): DecisionTargetInput => ({
  address: address.trim(),
  model: model.trim(),
  format,
  ...(isKeyRemoved ? { key: null } : key.trim() ? { key: key.trim() } : {}),
});

function withoutKeys(typed: Typed): Typed {
  const { main, lowStakes, fallbacks } = typed;
  if (![main, lowStakes, ...(fallbacks ?? [])].some((change) => change?.key)) return typed;
  return {
    ...(main ? { main: { ...main, key: '' } } : {}),
    ...(lowStakes ? { lowStakes: { ...lowStakes, key: '' } } : {}),
    ...(fallbacks ? { fallbacks: fallbacks.map((fallback) => ({ ...fallback, key: '' })) } : {}),
  };
}

export interface DecisionModelForm {
  readonly settings: DecisionModelSettings | undefined;
  readonly problem: string | undefined;
  readonly typed: Typed;
  readonly isSaving: boolean;
  readonly type: (next: Typed) => void;
  readonly save: () => Promise<void>;
  /** Asks one as it is typed. Nothing: it was not asked. */
  readonly test: (target: DecisionTargetInput) => Promise<ConnectionTest | undefined>;
}

/** Kept above the card, so that what was typed is still there after a look at another part of the settings. */
export function useDecisionModel(input: {
  readonly client: GoodVibesClient | null;
  readonly isShown: boolean;
  readonly isConnected: boolean;
  /** Asks to confirm a sign-in when the host wants that. */
  readonly callWithStepUp: ProgramRpcCall;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onError: (err: unknown) => void;
}): DecisionModelForm {
  const { client, isShown, isConnected, callWithStepUp, onNotify, onError } = input;
  const [settings, setSettings] = useState<DecisionModelSettings>();
  const [problem, setProblem] = useState<string>();
  const [typed, setTyped] = useState(NOTHING_TYPED);
  const [isSaving, setSaving] = useState(false);
  const shownClient = useRef(client);

  useEffect(() => {
    if (shownClient.current === client) return;
    shownClient.current = client;
    setSettings(undefined);
    setProblem(undefined);
    setTyped(NOTHING_TYPED);
    setSaving(false);
  }, [client]);

  // A typed key doesn't stay behind in a form that is no longer on the screen.
  useEffect(() => {
    if (!isShown) setTyped(withoutKeys);
  }, [isShown]);

  useEffect(() => {
    if (!client || !isShown || !isConnected) return;
    let last = 0;
    const read = (): void => {
      const at = ++last;
      void loadDecisionModel((method, params, options) => client.call(method, params, options)).then((now) => {
        if (at !== last) return;
        setSettings(now);
        setProblem(undefined);
      }, (err: unknown) => {
        if (at === last) setProblem(errMsg(err));
      });
    };
    read();
    const unsubscribe = client.subscribeEvents(({ event }) => {
      if (event.type === 'settings.updated') read();
    });
    return () => {
      last = -1;
      unsubscribe();
    };
  }, [client, isShown, isConnected]);

  const save = async (): Promise<void> => {
    if (!settings) return;
    const { main, lowStakes } = typed;
    const fallbacks = typed.fallbacks?.filter(({ address, model, key }) => address.trim() || model.trim() || key.trim());
    setSaving(true);
    try {
      const now = await saveDecisionModel(callWithStepUp, {
        ...(main ? { main: inputOf(draftOf(settings.main, main)) } : {}),
        ...(lowStakes && settings.lowStakes ? { lowStakes: inputOf(draftOf(settings.lowStakes, lowStakes)) } : {}),
        ...(fallbacks ? { fallbacks: fallbacks.map(inputOf) } : {}),
      });
      if (shownClient.current !== client) return;
      setSettings(now);
      setTyped((later) => (later === typed ? NOTHING_TYPED : later));
      onNotify('The decision model is saved.', 'success');
    } catch (err) {
      if (shownClient.current === client) onError(err);
    } finally {
      if (shownClient.current === client) setSaving(false);
    }
  };

  const test = async (target: DecisionTargetInput): Promise<ConnectionTest | undefined> => {
    try {
      return await testDecisionModel(callWithStepUp, target);
    } catch (err) {
      return isStepUpCancelledError(err) ? undefined : { works: false, message: errMsg(err) };
    }
  };

  return { settings, problem, typed, isSaving, type: (next) => setTyped((now) => ({ ...now, ...next })), save, test };
}

interface TargetFieldProps {
  readonly draft: Draft;
  readonly onChange: (change: Change) => void;
}

function AddressField({ draft, placeholder, help, onChange }: TargetFieldProps & { readonly placeholder: string; readonly help?: string | undefined }) {
  return (
    <Field label="Address" help={help}>
      <input
        {...AS_TYPED}
        className="gv-input gv-mono"
        autoComplete="off"
        inputMode="url"
        placeholder={placeholder}
        value={draft.address}
        // With another address, what was said about the key of the one before no longer counts.
        onChange={(event) => onChange({ address: event.target.value, isKeyRemoved: false, keyName: undefined })}
      />
    </Field>
  );
}

function ModelField({ draft, placeholder, onChange }: TargetFieldProps & { readonly placeholder: string }) {
  return (
    <Field label="Model">
      <input
        {...AS_TYPED}
        className="gv-input gv-mono"
        autoComplete="off"
        placeholder={placeholder}
        value={draft.model}
        onChange={(event) => onChange({ model: event.target.value })}
      />
    </Field>
  );
}

function FormatField({ draft, onChange }: TargetFieldProps) {
  return (
    <Field label="Format" help={DECISION_FORMAT_HELP[draft.format]}>
      <select
        className="gv-select"
        value={draft.format}
        onChange={(event) => {
          const format = DECISION_FORMATS.find((one) => one === event.target.value);
          if (format) onChange({ format });
        }}
      >
        {DECISION_FORMATS.map((format) => <option key={format} value={format}>{DECISION_FORMAT_NAMES[format]}</option>)}
      </select>
    </Field>
  );
}

function TestButton({ draft, name, test }: { readonly draft: Draft; readonly name: string; readonly test: DecisionModelForm['test'] }) {
  const target = inputOf(draft);
  const asTyped = JSON.stringify(target);
  /** What came of it counts for what was typed then. */
  const [last, setLast] = useState<{ readonly asTyped: string; readonly found?: ConnectionTest | undefined }>();
  const shown = last?.asTyped === asTyped ? last : undefined;
  const isTesting = shown !== undefined && shown.found === undefined;
  const run = async (): Promise<void> => {
    setLast({ asTyped });
    const found = await test(target);
    setLast((now) => (now?.asTyped !== asTyped ? now : found && { asTyped, found }));
  };
  return (
    <div className="gv-row-wrap" style={{ alignItems: 'center' }}>
      <button type="button" className="gv-btn" aria-label={`Test ${name}`} disabled={isTesting} onClick={() => void run()}>
        <PlugZap size={12} /> {isTesting ? 'Testing…' : 'Test'}
      </button>
      {shown?.found && <span role="status" style={shown.found.works ? { fontSize: 12 } : WARNING}>{shown.found.message}</span>}
    </div>
  );
}

function TargetKeyField({ draft, settings, onChange }: TargetFieldProps & { readonly settings: DecisionModelSettings }) {
  const has = decisionKeyOf(settings, draft);
  return (
    <KeyField
      typed={draft.key}
      isRemoved={draft.isKeyRemoved}
      hasKey={has !== undefined}
      isRemovable={has !== undefined && (has.variable === undefined || draft.keyName !== undefined)}
      help={has === undefined
        ? noDecisionKeyLine(settings, draft.address)
        : has.variable === undefined ? undefined : `Now from ${has.variable}. A key you type is used instead.`}
      onChange={(key, isKeyRemoved) => onChange({ key, isKeyRemoved })}
    />
  );
}

export function DecisionModel({ settings, problem, typed, isSaving, type, save, test }: DecisionModelForm) {
  const rows = useRowKeys((typed.fallbacks ?? settings?.fallbacks ?? []).length);
  if (!settings) {
    return (
      <div className="gv-card">
        <strong>Decision model</strong>
        {problem === undefined
          ? <span className="gv-muted" style={{ fontSize: 12 }}>Loading…</span>
          : <span role="alert" style={WARNING}>Its settings could not be loaded: {problem}</span>}
      </div>
    );
  }
  const { usual } = settings;
  const main = draftOf(settings.main, typed.main);
  const lowStakes = settings.lowStakes && draftOf(settings.lowStakes, typed.lowStakes);
  const fallbacks = typed.fallbacks ?? settings.fallbacks.map((fallback) => draftOf(fallback));
  const isTyped = typed.main !== undefined || typed.lowStakes !== undefined || typed.fallbacks !== undefined;
  const changeMain = (change: Change): void => type({ main: { ...typed.main, ...change } });
  const changeLowStakes = (change: Change): void => type({ lowStakes: { ...typed.lowStakes, ...change } });
  const changeFallback = (at: number, change: Change): void => {
    type({ fallbacks: fallbacks.map((one, index) => (index === at ? { ...one, ...change } : one)) });
  };
  const move = (at: number, by: 1 | -1): void => {
    const next = [...fallbacks];
    next.splice(at + by, 0, ...next.splice(at, 1));
    type({ fallbacks: next });
  };

  return (
    <form
      className="gv-card"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void save();
      }}
    >
      <strong>Decision model</strong>
      <span className="gv-muted" style={{ fontSize: 12 }}>At medium and high it decides what the agent may do without asking you.</span>
      <AddressField
        draft={main}
        placeholder={usual.address}
        help={`On this computer, in your network or on the internet. Empty: ${usual.address}`}
        onChange={changeMain}
      />
      <ModelField draft={main} placeholder={usual.model} onChange={changeMain} />
      <FormatField draft={main} onChange={changeMain} />
      <TargetKeyField draft={main} settings={settings} onChange={changeMain} />
      <TestButton draft={main} name="the decision model" test={test} />
      {lowStakes && (
        <>
          <div className="gv-section-label">Where little can go wrong</div>
          <span className="gv-muted" style={{ fontSize: 12 }}>Asked there instead of the decision model. Empty: the decision model is asked there too.</span>
          <AddressField draft={lowStakes} placeholder="" onChange={changeLowStakes} />
          <ModelField draft={lowStakes} placeholder={main.model || usual.model} onChange={changeLowStakes} />
          {lowStakes.address.trim() && (
            <>
              <FormatField draft={lowStakes} onChange={changeLowStakes} />
              <TargetKeyField draft={lowStakes} settings={settings} onChange={changeLowStakes} />
              <TestButton draft={{ ...lowStakes, model: lowStakes.model || main.model }} name="the one where little can go wrong" test={test} />
            </>
          )}
        </>
      )}
      <strong style={{ fontSize: 13, marginTop: 6 }}>Fallbacks</strong>
      <span className="gv-muted" style={{ fontSize: 12 }}>Asked in this order when the decision model does not answer.</span>
      {fallbacks.map((fallback, at) => (
        <fieldset key={rows.keys[at]} style={{ display: 'flex', flexDirection: 'column', gap: 6, border: 0, margin: 0, padding: 0, minWidth: 0 }}>
          <div className="gv-row-between">
            <span>Fallback {at + 1}</span>
            <div className="gv-row">
              <button type="button" className="gv-icon-btn" aria-label={`Move fallback ${at + 1} up`} disabled={at === 0} onClick={() => move(at, -1)}><ArrowUp size={12} /></button>
              <button type="button" className="gv-icon-btn" aria-label={`Move fallback ${at + 1} down`} disabled={at === fallbacks.length - 1} onClick={() => move(at, 1)}><ArrowDown size={12} /></button>
              <button
                type="button"
                className="gv-icon-btn"
                aria-label={`Remove fallback ${at + 1}`}
                onClick={() => {
                  rows.drop(at);
                  type({ fallbacks: fallbacks.filter((_, index) => index !== at) });
                }}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>
          <AddressField draft={fallback} placeholder="http://localhost:8080" onChange={(change) => changeFallback(at, change)} />
          <ModelField draft={fallback} placeholder={usual.model} onChange={(change) => changeFallback(at, change)} />
          <FormatField draft={fallback} onChange={(change) => changeFallback(at, change)} />
          {fallback.address.trim() && (
            <>
              <TargetKeyField draft={fallback} settings={settings} onChange={(change) => changeFallback(at, change)} />
              <TestButton draft={fallback} name={`fallback ${at + 1}`} test={test} />
            </>
          )}
        </fieldset>
      ))}
      <div className="gv-row-between">
        <button type="button" className="gv-btn" onClick={() => type({ fallbacks: [...fallbacks, draftOf({ address: '', model: '', format: 'decision' })] })}>
          <Plus size={12} /> Add a fallback
        </button>
        <button type="submit" className="gv-btn gv-btn-accent" disabled={isSaving || !isTyped}>{isSaving ? 'Saving…' : 'Save'}</button>
      </div>
      {problem && <span role="alert" style={WARNING}>These settings could not be loaded again: {problem}</span>}
    </form>
  );
}
