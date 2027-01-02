/** The models of an account: their order, favourites, the hidden ones and those the program does not list. */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Eye, EyeOff, Star, Trash2 } from 'lucide-react';
import { lastProgramModels, type GoodVibesClient } from '@goodvibes/client-runtime';
import {
  movedOrder,
  typedLevels,
  type AccountModels,
  type ProgramAccountSettings,
  type ProgramModels,
} from '@goodvibes/contracts/programs';
import { errMsg } from '../lib/rpc-helpers.ts';
import { programCallOf } from './ProgramSignIn.tsx';

/** A program can offer the models of many providers. */
const MOST_SHOWN = 60;

function toggled(ids: readonly string[] | undefined, id: string): readonly string[] {
  return ids?.includes(id) ? ids.filter((other) => other !== id) : [...(ids ?? []), id];
}

export function ProgramAccountModels(props: {
  readonly client: GoodVibesClient;
  readonly account: ProgramAccountSettings;
  /** With another one than before another account may be signed in, with models of its own. */
  readonly revision: number;
  readonly onChange: (models: AccountModels) => Promise<boolean>;
}) {
  const { client, account, onChange } = props;
  const wanted = account.models;
  const [list, setList] = useState<ProgramModels>();
  const [problem, setProblem] = useState<string>();
  const [search, setSearch] = useState('');
  const [isSaving, setSaving] = useState(false);
  const [typed, setTyped] = useState({ id: '', name: '', levels: '' });
  const asked = useRef(0);

  useEffect(() => {
    const turn = ++asked.current;
    lastProgramModels(programCallOf(client), { driverId: account.driverId, acpAgentId: account.acpAgentId }, true).then(
      (next) => {
        if (asked.current !== turn) return;
        setList(next);
        setProblem(undefined);
      },
      (err: unknown) => { if (asked.current === turn) setProblem(errMsg(err)); },
    );
    return () => { asked.current += 1; };
  }, [client, account.driverId, account.acpAgentId, wanted, props.revision]);

  const save = async (models: AccountModels): Promise<boolean> => {
    setSaving(true);
    try {
      return await onChange(models);
    } finally {
      setSaving(false);
    }
  };
  const move = (id: string, by: -1 | 1): void => {
    const order = movedOrder(list?.models ?? [], wanted, id, by);
    if (order) void save({ order });
  };
  const add = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const id = typed.id.trim();
    if (!id) return;
    const thinking = typedLevels(typed.levels);
    const model = { id, ...(typed.name.trim() ? { name: typed.name.trim() } : {}), ...(thinking.length > 0 ? { thinking } : {}) };
    if (await save({ own: [...(wanted.own ?? []), model] })) setTyped((now) => (now === typed ? { id: '', name: '', levels: '' } : now));
  };

  const needle = search.trim().toLowerCase();
  const found = (list?.models ?? []).filter(({ id, displayName }) => !needle || `${id} ${displayName}`.toLowerCase().includes(needle));
  const said = problem ?? list?.problem?.message;
  return (
    <>
      <strong>Models</strong>
      {said && <span role="status" style={{ color: 'var(--warn)', fontSize: 12 }}>{said}</span>}
      {!list && !problem && <span className="gv-muted">Reading the models…</span>}
      {(list?.models.length ?? 0) > 12 && (
        <input className="gv-input" aria-label="Search the models" placeholder="Search the models" value={search} onChange={(event) => setSearch(event.target.value)} />
      )}
      {found.slice(0, MOST_SHOWN).map(({ id, displayName }) => {
        const isHidden = wanted.hidden?.includes(id) === true;
        const isFavourite = wanted.favourites?.includes(id) === true;
        const isOwn = wanted.own?.some((own) => own.id === id) === true;
        return (
          <div key={id} className="gv-row-between" style={{ gap: 8 }}>
            <span className="gv-truncate" title={id} style={isHidden ? { opacity: 0.5 } : undefined}>{displayName}</span>
            <span className="gv-row" style={{ flexShrink: 0, gap: 2 }}>
              <button type="button" className="gv-icon-btn" aria-pressed={isFavourite} aria-label={`Favorite: ${displayName}`} title={isFavourite ? 'No longer a favorite' : 'Make it a favorite'} disabled={isSaving} onClick={() => void save({ favourites: toggled(wanted.favourites, id) })}>
                <Star size={14} {...(isFavourite ? { fill: 'currentColor' } : {})} />
              </button>
              <button type="button" className="gv-icon-btn" aria-label={`Move up: ${displayName}`} disabled={isSaving || needle !== ''} onClick={() => move(id, -1)}>
                <ArrowUp size={14} />
              </button>
              <button type="button" className="gv-icon-btn" aria-label={`Move down: ${displayName}`} disabled={isSaving || needle !== ''} onClick={() => move(id, 1)}>
                <ArrowDown size={14} />
              </button>
              {isOwn ? (
                <button type="button" className="gv-icon-btn" aria-label={`Remove: ${displayName}`} disabled={isSaving} onClick={() => void save({ own: wanted.own?.filter((own) => own.id !== id) ?? [] })}>
                  <Trash2 size={14} />
                </button>
              ) : (
                <button type="button" className="gv-icon-btn" aria-pressed={isHidden} aria-label={`Hide: ${displayName}`} title={isHidden ? 'Show it in the pickers again' : 'Hide it in the pickers'} disabled={isSaving} onClick={() => void save({ hidden: toggled(wanted.hidden, id) })}>
                  {isHidden ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              )}
            </span>
          </div>
        );
      })}
      {found.length > MOST_SHOWN && <span className="gv-muted" style={{ fontSize: 12 }}>{found.length - MOST_SHOWN} more. Search to see them.</span>}
      <form className="gv-row-wrap" onSubmit={(event) => void add(event)}>
        <input className="gv-input gv-mono" style={{ flex: '2 1 160px', minWidth: 0 }} aria-label="Model the program does not list" placeholder="Model not in the list" autoCapitalize="off" spellCheck={false} value={typed.id} onChange={(event) => setTyped({ ...typed, id: event.target.value })} />
        <input className="gv-input" style={{ flex: '1 1 125px', minWidth: 0 }} aria-label="Name to show for the model" placeholder="Name (optional)" value={typed.name} onChange={(event) => setTyped({ ...typed, name: event.target.value })} />
        <input className="gv-input gv-mono" style={{ flex: '1 1 135px', minWidth: 0 }} aria-label="Thinking levels of the model" placeholder="low, medium, high" autoCapitalize="off" spellCheck={false} value={typed.levels} onChange={(event) => setTyped({ ...typed, levels: event.target.value })} />
        <button type="submit" className="gv-btn" disabled={isSaving || !typed.id.trim()}>Add</button>
      </form>
    </>
  );
}
