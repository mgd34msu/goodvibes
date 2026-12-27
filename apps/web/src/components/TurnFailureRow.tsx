import { useState } from 'react';
import { classifyTurnFailure } from '@goodvibes/client-runtime/turn-failure';
import { AlertTriangle, ChevronDown, ChevronRight, Cpu, KeyRound, RefreshCw, Settings } from 'lucide-react';

const SETTINGS_LABELS = { connection: 'Connection Settings', agents: 'Agent Settings', permissions: 'Permission Settings' };

export function TurnFailureRow(props: {
  readonly errorText: string;
  readonly retrying?: boolean | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly onSwitchModel?: (() => void) | undefined;
  readonly onSignIn?: (() => void) | undefined;
  readonly onOpenSettings?: ((section: 'providers' | 'permissions') => void) | undefined;
}) {
  const { errorText, retrying, onRetry, onSwitchModel, onSignIn, onOpenSettings } = props;
  const [showDetail, setShowDetail] = useState(false);
  const classified = classifyTurnFailure(errorText);

  return (
    <div className="gv-turn-failure gv-turn-failure-row">
      <div className="gv-row">
        <AlertTriangle size={15} className="gv-text-danger" />
        <strong>{classified.title}</strong>
      </div>
      <div className="gv-muted" style={{ fontSize: 12 }}>{classified.guidance}</div>
      <div className="gv-row-wrap">
        {classified.canRetry && onRetry && (
          <button type="button" className="gv-btn gv-btn-accent" disabled={Boolean(retrying)} onClick={onRetry}>
            <RefreshCw size={12} /> {retrying ? 'Retrying…' : 'Retry'}
          </button>
        )}
        {classified.canSwitchModel && onSwitchModel && (
          <button type="button" className="gv-btn" onClick={onSwitchModel}>
            <Cpu size={12} /> Try Another Model
          </button>
        )}
        {classified.canSignIn && onSignIn && (
          <button type="button" className="gv-btn" onClick={onSignIn}>
            <KeyRound size={12} /> Sign In or Enter a Key
          </button>
        )}
        {classified.settings && onOpenSettings && (
          <button
            type="button"
            className="gv-btn"
            onClick={() => onOpenSettings(classified.settings === 'permissions' ? 'permissions' : 'providers')}
          >
            <Settings size={12} /> {SETTINGS_LABELS[classified.settings]}
          </button>
        )}
        <button type="button" className="gv-btn" onClick={() => setShowDetail((v) => !v)}>
          {showDetail ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          Details
        </button>
      </div>
      {showDetail && <pre className="gv-code">{classified.rawDetail}</pre>}
    </div>
  );
}
