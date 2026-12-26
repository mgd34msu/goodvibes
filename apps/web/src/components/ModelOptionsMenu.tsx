import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { X } from 'lucide-react';
import type { ModelOptionsView, OptionGroup } from '@goodvibes/client-runtime';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';

/** A longer list of choices can be searched. */
const ROWS_AT_A_GLANCE = 12;

/** The options of a conversation's model: beside the button that opens them, and on a phone a sheet from below. */
export function ModelOptionsMenu(props: {
  readonly view: ModelOptionsView;
  readonly anchor: HTMLElement | null;
  readonly onChoose: (id: string, value: string | boolean | null) => void;
  readonly onOpened: () => void;
  readonly onClose: () => void;
}) {
  const { view, anchor, onChoose, onOpened, onClose } = props;
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });
  useEffect(onOpened, [onOpened]);

  const place = anchor?.getBoundingClientRect();
  const position = {
    '--gv-options-right': `${place ? Math.max(8, window.innerWidth - place.right) : 8}px`,
    '--gv-options-bottom': `${place ? window.innerHeight - place.top + 6 : 8}px`,
  } as CSSProperties;

  return renderInModalPortal(
    <div ref={backdropRef} className="gv-options-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-options-menu"
        style={position}
        role="dialog"
        aria-modal="true"
        aria-label="Model options"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between gv-options-head">
          <strong>Model options</strong>
          <button type="button" className="gv-icon-btn" aria-label="Close model options" onClick={onClose}><X size={14} /></button>
        </div>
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
      </div>
    </div>,
    portalTarget,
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
