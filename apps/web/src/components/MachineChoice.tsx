import type { OtherMachine } from '@goodvibes/client-runtime/agent-list';
import type { OtherMachines } from '../lib/machines.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';

/** Chooses one of the user's other machines by its name. `value` is its ID, or empty for none in particular. */
export function MachineChoice({ label, machines, value, onChange }: {
  readonly label: string;
  readonly machines: readonly OtherMachine[];
  readonly value: string;
  readonly onChange: (id: string) => void;
}) {
  return (
    <select className="gv-select" style={{ flex: '1 1 210px', minWidth: 0 }} aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">No particular machine</option>
      {machines.map(({ id, name, state }) => <option key={id} value={id}>{state ? `${name} (${state})` : name}</option>)}
      {value !== '' && machines.every(({ id }) => id !== value) && <option value={value}>A machine that is no longer in the list</option>}
    </select>
  );
}

/** Why the other machines are not shown. Nothing where there can't be any. */
export function MachinesLine({ reading, load }: OtherMachines) {
  if (!reading || reading.isOff || reading.isRefused) return null;
  return <LoadStatusLine reading={reading} what="Your other machines" onLoad={() => load({ isByPerson: true })} />;
}
