import { useEffect, useState } from 'react';
import type { ModelOptionsView, OptionGroup } from '@goodvibes/client-runtime';
import { OptionsMenu } from './OptionsMenu.tsx';

/** A longer list of choices can be searched. */
const ROWS_AT_A_GLANCE = 12;

/** The options of a conversation's model. */
export function ModelOptionsMenu(props: {
  readonly view: ModelOptionsView;
  readonly anchor: HTMLElement | null;
  readonly onChoose: (id: string, value: string | boolean | null) => void;
  readonly onOpened: () => void;
  readonly onClose: () => void;
}) {
  const { view, anchor, onChoose, onOpened, onClose } = props;
  useEffect(onOpened, [onOpened]);

  return (
    <OptionsMenu title="Model options" anchor={anchor} onClose={onClose}>
      {view.note && <p className="gv-muted gv-options-note" role="status">{view.note}</p>}
      {view.groups.map((group) => <ChoiceGroup key={group.id} group={group} onChoose={onChoose} />)}
      {view.switches.map((option) => (
        <button
          key={option.id}
          type="button"
          role="switch"
          aria-checked={option.isOn}
          className="gv-option-row"
          onClick={() => onChoose(option.id, !option.isOn)}
        >
          <span className="gv-option-text">
            <span>{option.name}</span>
            {option.detail && <small className="gv-muted">{option.detail}</small>}
          </span>
          <span className="gv-switch" aria-checked={option.isOn} aria-hidden="true"><span className="gv-switch-thumb" /></span>
        </button>
      ))}
    </OptionsMenu>
  );
}

function ChoiceGroup({ group, onChoose }: {
  readonly group: OptionGroup;
  readonly onChoose: (id: string, value: string | null) => void;
}) {
  const [search, setSearch] = useState('');
  const wanted = search.trim().toLowerCase();
  const rows = group.rows.filter(({ label, value, detail }) => (
    [label, value, detail].some((words) => words?.toLowerCase().includes(wanted))
  ));
  return (
    <fieldset className="gv-option-group" disabled={group.blocked !== undefined}>
      <legend className="gv-section-label">{group.name}</legend>
      {(group.blocked ?? group.detail) && <p className="gv-muted gv-options-note">{group.blocked ?? group.detail}</p>}
      {group.rows.length > ROWS_AT_A_GLANCE && (
        <input
          type="search"
          className="gv-input gv-option-search"
          aria-label={`Search ${group.name}`}
          placeholder={`Search ${group.rows.length} choices`}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      )}
      {rows.length === 0 && <p className="gv-muted gv-options-note" role="status">Nothing matches.</p>}
      {rows.map((row) => (
        <label key={row.value ?? ''} className={`gv-option-row ${row.blocked ? 'blocked' : ''}`}>
          <input
            type="radio"
            name={`gv-option-${group.id}`}
            checked={row.isOn}
            disabled={row.blocked !== undefined}
            onChange={() => onChoose(group.id, row.value)}
          />
          <span className="gv-option-text">
            <span>{row.label}{row.isDefault && row.value !== null && <span className="gv-muted"> · default</span>}</span>
            {(row.blocked ?? row.detail) && <small className="gv-muted">{row.blocked ?? row.detail}</small>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}
