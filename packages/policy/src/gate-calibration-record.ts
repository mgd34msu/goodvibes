import type { CalibrationRecord } from '@goodvibes/judgment';

/**
 * A calibration record as written by `scripts/calibrate.ts --gate`:
 * records the measurements, source label, and System One endpoint/model measured.
 */
export type GateCalibrationRecord = CalibrationRecord & {
  readonly source?: string | undefined;
  readonly endpoint?: string | undefined;
};

/**
 * Shipped gate calibration record for `goodvibes-next` (`bun scripts/calibrate.ts --gate`).
 * `null` until an operator or release calibration run writes measurements against the
 * configured System One endpoint (hosted Jev or self-hosted local System One model).
 */
export const GATE_CALIBRATION_RECORD: GateCalibrationRecord | null = null;
