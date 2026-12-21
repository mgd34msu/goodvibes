import { unrefTimer } from '@goodvibes/contracts';
import {
  DEFAULT_EVENT_RETENTION_POLICY,
  MAX_EVENT_RETENTION_MAX_EVENTS,
  MIN_EVENT_RETENTION_MAX_EVENTS,
  normalizeEventRetentionPolicy,
  resolveContainedArchiveDir,
  type EventRetentionPolicy,
  type EventSink,
  type EventSinkDiagnostics,
} from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';

export const EVENT_RETENTION_SETTING_KEYS = {
  maxEvents: 'events.retention.maxEvents',
  maxAgeDays: 'events.retention.maxAgeDays',
  archiveEnabled: 'events.retention.archiveEnabled',
  archiveDir: 'events.retention.archiveDir',
} as const;

const KNOWN_EVENT_RETENTION_KEYS: ReadonlySet<string> = new Set(Object.values(EVENT_RETENTION_SETTING_KEYS));

export const DEFAULT_IDLE_MAINTENANCE_INTERVAL_MS = 5 * 60_000;

export interface DaemonDbDiagnostics extends EventSinkDiagnostics {
  readonly readWorkerEnabled: boolean;
  readonly readWorkerRunning: boolean;
  readonly archivedThroughSeq: number;
}

export function buildDaemonDbDiagnostics(
  sink: EventSink,
  secretValuesProvider?: () => readonly string[],
): DaemonDbDiagnostics {
  const base = sink.getDiagnostics();
  const safeIntegrityWarning = base.integrityWarning !== null
    ? redactLocalText(base.integrityWarning, secretValuesProvider?.() ?? [])
    : null;
  return {
    ...base,
    integrityWarning: safeIntegrityWarning,
    readWorkerEnabled: sink.isReadWorkerEnabled(),
    readWorkerRunning: sink.isReadWorkerRunning(),
    archivedThroughSeq: sink.getArchivedThroughSeq(),
  };
}

function readRawRetentionSettings(sink: EventSink): Partial<EventRetentionPolicy> {
  const maxEvents = sink.getSetting<unknown>(EVENT_RETENTION_SETTING_KEYS.maxEvents, undefined);
  const maxAgeDays = sink.getSetting<unknown>(EVENT_RETENTION_SETTING_KEYS.maxAgeDays, undefined);
  const archiveEnabled = sink.getSetting<unknown>(EVENT_RETENTION_SETTING_KEYS.archiveEnabled, undefined);
  const archiveDir = sink.getSetting<unknown>(EVENT_RETENTION_SETTING_KEYS.archiveDir, undefined);
  return {
    ...(typeof maxEvents === 'number' ? { maxEvents } : {}),
    ...(typeof maxAgeDays === 'number' ? { maxAgeDays } : {}),
    ...(typeof archiveEnabled === 'boolean' ? { archiveEnabled } : {}),
    ...(typeof archiveDir === 'string' && archiveDir.trim().length > 0 ? { archiveDir: archiveDir.trim() } : {}),
  };
}

/**
 * Validate a single `events.retention.*` setting update against strict bounds and `dataDir/archives/`
 * containment BEFORE persisting to SQLite. Returns the normalized value to store.
 */
export function validateEventRetentionSetting(
  sink: EventSink,
  dataDir: string,
  key: string,
  value: unknown,
): unknown {
  if (!KNOWN_EVENT_RETENTION_KEYS.has(key)) {
    throw new Error(
      `Unknown event retention setting "${key}". Allowed keys: ${[...KNOWN_EVENT_RETENTION_KEYS].join(', ')}`,
    );
  }

  const candidate: {
    maxEvents?: number | undefined;
    maxAgeDays?: number | undefined;
    archiveEnabled?: boolean | undefined;
    archiveDir?: string | undefined;
  } = { ...readRawRetentionSettings(sink) };

  let normalizedValue: unknown = value;

  if (key === EVENT_RETENTION_SETTING_KEYS.maxEvents) {
    if (value === null) {
      delete candidate.maxEvents;
    } else if (
      typeof value !== 'number'
      || !Number.isFinite(value)
      || !Number.isInteger(value)
      || value < MIN_EVENT_RETENTION_MAX_EVENTS
      || value > MAX_EVENT_RETENTION_MAX_EVENTS
    ) {
      throw new Error(
        `events.retention.maxEvents must be null or an integer between ${MIN_EVENT_RETENTION_MAX_EVENTS} and ${MAX_EVENT_RETENTION_MAX_EVENTS}`,
      );
    } else {
      candidate.maxEvents = value;
    }
  } else if (key === EVENT_RETENTION_SETTING_KEYS.maxAgeDays) {
    if (value === null) {
      delete candidate.maxAgeDays;
    } else if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error('events.retention.maxAgeDays must be null or a positive finite number');
    } else {
      candidate.maxAgeDays = value;
    }
  } else if (key === EVENT_RETENTION_SETTING_KEYS.archiveEnabled) {
    if (value === null) {
      candidate.archiveEnabled = false;
      normalizedValue = false;
    } else if (typeof value !== 'boolean') {
      throw new Error('events.retention.archiveEnabled must be a boolean');
    } else {
      candidate.archiveEnabled = value;
    }
  } else if (key === EVENT_RETENTION_SETTING_KEYS.archiveDir) {
    if (value === null || (typeof value === 'string' && value.trim() === '')) {
      delete candidate.archiveDir;
      normalizedValue = null;
    } else if (typeof value !== 'string' || value.includes('\0')) {
      throw new Error('events.retention.archiveDir must be null or a valid path string without NUL bytes');
    } else {
      const contained = resolveContainedArchiveDir(dataDir, value.trim());
      candidate.archiveDir = contained;
      normalizedValue = contained;
    }
  }

  // Verify the combined policy normalizes cleanly against `dataDir` before accepting.
  const combined: Partial<EventRetentionPolicy> = {
    ...(candidate.maxEvents !== undefined ? { maxEvents: candidate.maxEvents } : {}),
    ...(candidate.maxAgeDays !== undefined ? { maxAgeDays: candidate.maxAgeDays } : {}),
    ...(candidate.archiveEnabled !== undefined ? { archiveEnabled: candidate.archiveEnabled } : {}),
    ...(candidate.archiveDir !== undefined ? { archiveDir: candidate.archiveDir } : {}),
  };
  normalizeEventRetentionPolicy(combined, dataDir);
  return normalizedValue;
}

/**
 * Load persisted `events.retention.*` settings from SQLite and apply them to `sink`.
 * On boot with corrupt persisted values, logs a redacted warning and falls back to defaults.
 */
export function applyEventRetentionPolicyFromSettings(
  sink: EventSink,
  dataDir: string,
  secretValuesProvider?: () => readonly string[],
): EventRetentionPolicy {
  try {
    const normalized = normalizeEventRetentionPolicy(readRawRetentionSettings(sink), dataDir);
    return sink.setRetentionPolicy(normalized);
  } catch (err) {
    const msg = redactLocalText(err instanceof Error ? err.message : String(err), secretValuesProvider?.() ?? []);
    console.warn(`[goodvibes-daemon] Invalid persisted events.retention.* settings; falling back to defaults: ${msg}`);
    return sink.setRetentionPolicy(DEFAULT_EVENT_RETENTION_POLICY);
  }
}

/**
 * Start the periodic idle maintenance timer that runs event retention + incremental vacuum +
 * passive WAL checkpointing ONLY while `isDaemonIdle()` returns true.
 */
export function startDaemonIdleMaintenanceTimer(deps: {
  readonly sink: EventSink;
  readonly isDaemonIdle: () => boolean;
  readonly intervalMs?: number | undefined;
}): ReturnType<typeof setInterval> {
  const intervalMs = Math.max(50, Math.floor(deps.intervalMs ?? DEFAULT_IDLE_MAINTENANCE_INTERVAL_MS));
  const timer = setInterval(() => {
    if (!deps.isDaemonIdle()) return;
    try {
      deps.sink.runEventRetentionPass();
    } catch {
      // Best-effort retention pass during idle maintenance
    }
    try {
      deps.sink.runIdleMaintenance();
    } catch {
      // Best-effort incremental vacuum + WAL checkpoint during idle maintenance
    }
  }, intervalMs);
  unrefTimer(timer);
  return timer;
}
