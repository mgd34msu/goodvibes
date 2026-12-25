import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Cpu, RefreshCw, Search, SlidersHorizontal, Sparkles, X } from 'lucide-react';
import {
  groupProgramModels,
  hasAccountChoice,
  loadProgramModels,
  unlistedProgramModel,
  type AccountChoice,
  type GoodVibesClient,
  type ModelOptionsView,
  type ProgramChoice,
} from '@goodvibes/client-runtime';
import { acpSelection, findProgramModel, THINKING_OPTION, type ProgramModels } from '@goodvibes/contracts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { AccountMark } from './AccountParts.tsx';

/** The model picker of a conversation an outside program answers: only what that program lists for its account. */
export function ProgramModelPicker(props: {
  readonly client: GoodVibesClient | null;
  readonly program: ProgramChoice;
  /** The accounts of the program; one alone is not shown. */
  readonly accounts?: readonly AccountChoice[] | undefined;
  readonly programName: string;
  readonly currentModel: string | undefined;
  readonly onClose: () => void;
  /** Without a model, the program's own default runs. */
  readonly onSelectModel: (modelId: string | undefined, accountId: string | undefined) => void;
  /** What can be set for the model of the conversation. */
  readonly options: ModelOptionsView | undefined;
  readonly onChooseOption: (id: string, value: string | null) => void;
  readonly onOpenOptions: () => void;
  readonly onSignIn: (accountId: string | undefined) => void;
}) {
  const { client, onClose, onSelectModel, onChooseOption, onOpenOptions, onSignIn } = props;
  const { driverId, acpAgentId } = props.program;
  const [lookedAt, setLookedAt] = useState<string>();
  const accountId = lookedAt ?? props.program.accountId;
  const accounts = props.accounts && hasAccountChoice(props.accounts) ? props.accounts : [];
  const chosen = accounts.find(({ account }) => account.id === accountId);
  const programName = chosen?.account.name ?? props.programName;
  // What is set belongs to the account the conversation is with.
  const isCurrentAccount = accountId === props.program.accountId;
  const currentModel = isCurrentAccount ? props.currentModel : undefined;
  const options = isCurrentAccount ? props.options : undefined;
  const [list, setList] = useState<ProgramModels | undefined>(undefined);
  const [isAsking, setIsAsking] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');
  const [typedModel, setTypedModel] = useState(acpSelection(currentModel).model ?? '');
  const loadRef = useRef(0);

  const load = useCallback((forceRefresh: boolean): void => {
    if (!client) return;
    const turn = ++loadRef.current;
    setIsAsking(true);
    setLoadError('');
    void loadProgramModels(
      (method, params, options) => client.call(method, params, options),
      { driverId, acpAgentId, accountId },
      (next, stillAsking) => {
        if (loadRef.current !== turn) return;
        setList(next);
        setIsAsking(stillAsking);
      },
      forceRefresh,
    ).catch((err: unknown) => {
      if (loadRef.current !== turn) return;
      setLoadError(errMsg(err));
      setIsAsking(false);
    });
  }, [client, driverId, acpAgentId, accountId]);

  const isBlocked = chosen?.blocked !== undefined;
  useEffect(() => {
    setList(undefined);
    if (isBlocked) {
      setIsAsking(false);
      return undefined;
    }
    load(false);
    return () => {
      loadRef.current += 1;
    };
  }, [load, isBlocked]);

  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });

  const groups = useMemo(() => groupProgramModels(list?.models ?? [], search), [list, search]);
  const current = list ? findProgramModel(list.models, currentModel) : undefined;
  const unlisted = unlistedProgramModel(list, currentModel);
  const problem = loadError || list?.problem?.message;
  const thinking = options?.groups.find(({ id }) => id === THINKING_OPTION);

  const select = (modelId: string | undefined): void => {
    onSelectModel(modelId, accountId);
    onClose();
  };

  const row = (key: string, label: string, detail: string | undefined, isSelected: boolean, modelId: string | undefined) => (
    <button
      key={key}
      type="button"
      className={`gv-nav-item ${isSelected ? 'active' : ''}`}
      onClick={() => select(modelId)}
    >
      <span className="gv-truncate">{label}</span>
      <span className="gv-row" style={{ gap: 6, flexShrink: 0, minWidth: 0 }}>
        {detail && <code className="gv-muted gv-truncate">{detail}</code>}
        {isSelected && <Check size={13} className="gv-text-success" />}
      </span>
    </button>
  );

  return renderInModalPortal(
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal gv-model-picker-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Models of ${programName}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
          <div className="gv-row">
            <Cpu size={16} />
            <strong>{programName}: models of your account{list?.models.length ? ` (${list.models.length})` : ''}</strong>
          </div>
          <div className="gv-row">
            <button type="button" className="gv-btn" disabled={!client || isAsking} onClick={() => load(true)}>
              <RefreshCw size={12} /> {isAsking ? 'Refreshing...' : 'Refresh'}
            </button>
            <button type="button" className="gv-icon-btn" aria-label="Close model picker" onClick={onClose}><X size={16} /></button>
          </div>
        </div>

        {accounts.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 16px 0' }}>
            <div className="gv-row-wrap" role="group" aria-label="Account">
              {accounts.map(({ account, mark, note, blocked }) => (
                <button
                  key={account.id}
                  type="button"
                  aria-pressed={account.id === accountId}
                  className={`gv-btn ${account.id === accountId ? 'gv-btn-accent' : ''}`}
                  title={blocked ?? note}
                  onClick={() => setLookedAt(account.id)}
                >
                  <AccountMark mark={mark} color={account.id === accountId ? undefined : account.color} /> {account.name}
                </button>
              ))}
            </div>
            {(chosen?.blocked ?? chosen?.note) && (
              <span role="status" style={{ fontSize: 12, color: chosen?.blocked ? 'var(--warn)' : 'var(--text-3)' }}>{chosen?.blocked ?? chosen?.note}</span>
            )}
          </div>
        )}

        {isBlocked ? <div style={{ height: 12 }} /> : (<>
        <div className="gv-palette-input-row" style={{ padding: '10px 16px' }}>
          <Search size={15} />
          <input
            className="gv-palette-input"
            placeholder={`Search the models of ${programName}...`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <div className="gv-model-col" style={{ borderRight: 'none' }}>
          {problem && (
            <div className="gv-banner-warn gv-row-between" role="status">
              <span>{problem}{list?.models.length ? ' This is the last list it gave.' : ''}</span>
              <span className="gv-row">
                {list?.problem?.canSignIn && (
                  <button type="button" className="gv-btn gv-btn-accent" onClick={() => { onClose(); onSignIn(accountId); }}>Sign in</button>
                )}
                <button type="button" className="gv-btn" disabled={isAsking} onClick={() => load(true)}>Retry</button>
              </span>
            </div>
          )}
          {unlisted && (
            <div className="gv-banner-warn" role="status">
              This conversation uses <code>{unlisted}</code>, which is not among the models {programName} lists for your account.
            </div>
          )}
          <div className="gv-model-list">
            {!search.trim() && row('default', `${programName}'s own default`, undefined, !acpSelection(currentModel).model, undefined)}
            {groups.map((group) => (
              <div key={group.name ?? 'all'}>
                {group.name && <div className="gv-section-label">{group.name} ({group.models.length})</div>}
                {group.models.map((model) => row(
                  model.id,
                  model.displayName,
                  model.id === model.displayName ? undefined : model.id,
                  model.id === current?.id,
                  model.id,
                ))}
              </div>
            ))}
            {groups.length === 0 && (search.trim() || !problem) && (
              <div className="gv-muted" style={{ padding: 10, fontSize: 12 }}>
                {search.trim() ? 'No model fits this search.' : isAsking ? `Asking ${programName} for its models...` : `${programName} lists no models.`}
              </div>
            )}
          </div>
          <form
            className="gv-row"
            style={{ padding: '8px 6px 0' }}
            onSubmit={(e) => {
              e.preventDefault();
              if (typedModel.trim()) select(typedModel.trim());
            }}
          >
            <input
              className="gv-input gv-mono"
              style={{ flex: 1 }}
              placeholder="Type a model name..."
              value={typedModel}
              onChange={(e) => setTypedModel(e.target.value)}
            />
            <button type="submit" className="gv-btn gv-btn-accent">Use</button>
          </form>
        </div>
        </>)}

        {options && (
          <div className="gv-model-picker-footer">
            {thinking && (
              <>
                <div className="gv-row">
                  <Sparkles size={14} />
                  <strong>Thinking:</strong>
                </div>
                <div className="gv-row-wrap">
                  {thinking.rows.map((row) => (
                    <button
                      key={row.value ?? ''}
                      type="button"
                      className={`gv-btn ${row.isOn ? 'gv-btn-accent' : ''}`}
                      disabled={thinking.blocked !== undefined}
                      title={thinking.blocked ?? row.detail}
                      onClick={() => onChooseOption(thinking.id, row.value)}
                    >
                      {row.label}
                    </button>
                  ))}
                </div>
              </>
            )}
            <button type="button" className="gv-btn" onClick={onOpenOptions}>
              <SlidersHorizontal size={12} /> All options
            </button>
          </div>
        )}
      </div>
    </div>,
    portalTarget,
  );
}
