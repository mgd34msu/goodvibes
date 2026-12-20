import type { CalibrationRecord, PortCalibratedBands } from '@goodvibes/judgment';

export type GateCalibrationBands = PortCalibratedBands;

export const GATE_CALIBRATION_FILENAME = 'gate-calibration.json';

/**
 * A calibration record as written by `scripts/calibrate.ts --gate` or saved to
 * `~/.goodvibes/v4/gate-calibration.json`: records the measurements, source label,
 * System One endpoint/model measured, and optional empirically calibrated yes/no bands.
 */
export type GateCalibrationRecord = CalibrationRecord & {
  readonly source?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly bands?: GateCalibrationBands | undefined;
};

/**
 * Shipped gate calibration record for `goodvibes-next` (`bun scripts/calibrate.ts --gate`).
 * `null` until an operator or release calibration run writes measurements against the
 * configured System One endpoint (hosted Jev or self-hosted local System One model).
 */
export const GATE_CALIBRATION_RECORD: GateCalibrationRecord | null = null;
