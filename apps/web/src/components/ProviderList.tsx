/** Every provider in Settings with the button for its key: those that are set up first, then the others. */
import { useMemo, type Dispatch, type SetStateAction } from 'react';
import { KeyRound } from 'lucide-react';
import { keyHoldLine, keyHoldReason } from '@goodvibes/contracts/key-availability';
import { keyPlaceLine, onlyMissing } from '@goodvibes/contracts/provider-settings';
import { mayDoEverything, useRights } from '../lib/rights.ts';
import { resolveProviderDisplayName } from './ModelPicker.tsx';
import { ProviderForm } from './ProviderForm.tsx';
import type { ProviderEntry } from './settings-sections.ts';

type SaveAccess = (provider: ProviderEntry, keyName: string, changes: Readonly<Record<string, string | null>>) => Promise<boolean>;

/** Also when something about it isn't right yet: that is what its owner looks for here. */
const isSetUp = (p: ProviderEntry): boolean => p.configured || p.keyPlace !== undefined || p.hold !== undefined || p.access !== undefined;

function ProviderRow({ provider: p, isFixed, isOpen, onToggle, onClose, onSave }: {
  readonly provider: ProviderEntry;
  /** Nothing can be changed about it on this connection. */
  readonly isFixed: boolean;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly onClose: () => void;
  readonly onSave: SaveAccess;
}) {
  const { apiKeyEnv, keyPlace, hold } = p;
  const problem = hold ? keyHoldLine(hold) : onlyMissing(p);
  const reason = hold && keyHoldReason(hold);
  return (
    <div data-row={p.id} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div className="gv-row-between" style={{ fontSize: 12 }}>
        <div style={{ minWidth: 0 }}>
          <strong>{resolveProviderDisplayName(p)}</strong>
          {apiKeyEnv && <div className="gv-muted" style={{ fontSize: 11 }}>{keyPlace ? keyPlaceLine(keyPlace) : apiKeyEnv}</div>}
          {reason && <div style={{ fontSize: 11, overflowWrap: 'anywhere' }}>{reason}</div>}
        </div>
        <div className="gv-row">
          {problem && <span className="gv-pill gv-pill-warn">{problem}</span>}
          {apiKeyEnv && !isFixed && (
            <button type="button" className="gv-btn" aria-expanded={isOpen} onClick={onToggle}>
              <KeyRound size={11} style={p.configured && !hold ? { color: 'var(--ok)' } : undefined} />
              {isSetUp(p) ? (p.settings ? 'Edit' : 'Edit key') : p.settings ? 'Set it up' : 'Set key'}
            </button>
          )}
        </div>
      </div>
      {apiKeyEnv && isOpen && !isFixed && (
        <ProviderForm provider={p} keyName={apiKeyEnv} onSave={(changes) => onSave(p, apiKeyEnv, changes)} onClose={onClose} />
      )}
    </div>
  );
}

export function ProviderList({ providers, isRead, openId, onOpen, onSave }: {
  readonly providers: readonly ProviderEntry[];
  readonly isRead: boolean;
  /** The one whose form is open. */
  readonly openId: string | null;
  readonly onOpen: Dispatch<SetStateAction<string | null>>;
  readonly onSave: SaveAccess;
}) {
  const isFixed = !mayDoEverything(useRights());
  const groups = useMemo(() => {
    const byName = [...providers].sort((a, b) => resolveProviderDisplayName(a).localeCompare(resolveProviderDisplayName(b), undefined, { sensitivity: 'base' }));
    return [byName.filter(isSetUp), isFixed ? [] : byName.filter((p) => !isSetUp(p))].filter(({ length }) => length > 0);
  }, [providers, isFixed]);
  return (
    <div className="gv-card" data-row="keys">
      <strong>{isFixed ? 'Providers with a key' : `All providers${isRead ? ` (${providers.length})` : ''}`}</strong>
      <div className="gv-muted" style={{ fontSize: 12 }}>{isFixed && isRead && groups.length === 0 ? 'None yet.' : 'With your key, their models are in the model picker.'}</div>
      {groups.map((group, n) => (
        <div key={isSetUp(group[0]!) ? 'set up' : 'others'} style={{ display: 'flex', flexDirection: 'column', gap: 10, ...(n > 0 ? { borderTop: '1px solid var(--line)', paddingTop: 12 } : {}) }}>
          {group.map((p) => (
            <ProviderRow
              key={p.id}
              provider={p}
              isFixed={isFixed}
              isOpen={openId === p.id}
              onToggle={() => onOpen(openId === p.id ? null : p.id)}
              onClose={() => onOpen((now) => (now === p.id ? null : now))}
              onSave={onSave}
            />
          ))}
        </div>
      ))}
    </div>
  );
}
