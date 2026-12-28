import { isNotInstalled, programInList, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { DRIVER_IDS, type DriverId } from '@goodvibes/contracts';

/** Chooses a program by its name, with how each one stands. The service looks for them again when the list is opened. */
export function ProgramChoice({ label, client, programs, ids = DRIVER_IDS, startsHere = false, mayWorkElsewhere = false, prefix = '', value, isOff = false, className = 'gv-select', onChange }: {
  readonly label: string;
  readonly client: GoodVibesClient | null | undefined;
  readonly programs: ClientRuntimeState['drivers'];
  readonly ids?: readonly DriverId[];
  /** It begins on the computer of GoodVibes as soon as it is started, so one that isn't there can't be chosen. */
  readonly startsHere?: boolean;
  readonly mayWorkElsewhere?: boolean;
  readonly prefix?: string;
  readonly value: DriverId;
  readonly isOff?: boolean;
  readonly className?: string;
  readonly onChange: (id: DriverId) => void;
}) {
  return (
    <select
      className={className}
      style={{ minWidth: 0 }}
      aria-label={label}
      value={value}
      disabled={isOff}
      onFocus={() => { void client?.openDrivers().catch(() => {}); }}
      onChange={(event) => onChange(ids.find((id) => id === event.target.value) ?? value)}
    >
      {ids.map((id) => (
        <option key={id} value={id} disabled={startsHere && isNotInstalled(programs, id)}>{prefix}{programInList(programs, id, mayWorkElsewhere)}</option>
      ))}
    </select>
  );
}
