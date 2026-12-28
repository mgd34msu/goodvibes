import type { FormPlace } from '../lib/project-of-form.ts';

/** Says in a form where it goes, and lets another place be chosen. With one place there is nothing to say. */
export function ProjectSelect({ label, places, value, otherwise, onChange }: {
  readonly label: string;
  readonly places: readonly FormPlace[];
  /** The `id` of the place, or empty for none. */
  readonly value: string;
  /** What it means when none is chosen, where that is possible. */
  readonly otherwise?: string | undefined;
  readonly onChange: (id: string) => void;
}) {
  const place = places.find(({ id }) => id === value);
  if (otherwise === undefined && places.length < 2 && (place || !value)) return null;
  return (
    <select data-kept aria-label={label} className="gv-select" title={place?.folder} value={value} onChange={(event) => onChange(event.target.value)}>
      {otherwise !== undefined && <option value="">{otherwise}</option>}
      {!place && value && <option value={value}>No longer in GoodVibes</option>}
      {places.map(({ id, text }) => <option key={id} value={id}>{text}</option>)}
    </select>
  );
}
