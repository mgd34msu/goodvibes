/**
 * Playbook: Export Recovery
 *
 * Telemetry (OTLP) export that is off or not delivering.
 */
import type { Playbook } from '../types.js';
import { safeCheck } from '../safe-check.js';
import { readTraceExportState } from '../../telemetry/api.js';

/** Telemetry export recovery playbook. */
export const exportRecoveryPlaybook: Playbook = {
  id: 'export-recovery',
  name: 'Export Recovery',
  description: 'Diagnoses telemetry (OTLP) export that is off or not delivering. Agent work is not affected by an export failure.',
  symptoms: [
    'Traces or spans do not reach the collector',
    'OTLP export failed',
    'Telemetry export queue overflow',
  ],
  checks: [
    {
      id: 'export.otlp-endpoint-reachable',
      label: 'Trace export',
      description: 'Whether trace export is on in this app, and where it sends.',
      run: () => safeCheck(() => {
        const trace = readTraceExportState();
        const active = trace.endpoints.length > 0;
        const unreachable = trace.unreachable;
        if (active && unreachable.length > 0) {
          return {
            passed: false,
            summary: `OTLP export is configured for ${trace.endpoints.join(', ')}, but ${unreachable.join(', ')} is currently unreachable.`,
            severity: 'warning',
          };
        }
        return {
          passed: active,
          summary: active
            ? `OTLP export is on, sending to ${trace.endpoints.join(', ')}.`
            : trace.recording
              ? 'Spans are recorded in this app but not exported: set telemetry.otelMode to remote-export, configure telemetry.otlpEndpoint or OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_METRICS_ENDPOINT (and optionally telemetry.otlpLogsEnabled or OTEL_EXPORTER_OTLP_LOGS_ENDPOINT for redacted logs), and restart.'
              : 'OTLP export is off in this app.',
          severity: active ? 'info' : 'warning',
        };
      }),
    },
  ],
  steps: [
    { step: 1, title: 'Check the export mode and collector endpoint', action: 'Open /settings and search for telemetry to confirm telemetry.otelMode is set to remote-export (restart required), and verify telemetry.otlpEndpoint or the process environment variables OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, or OTEL_EXPORTER_OTLP_ENDPOINT.', kind: 'command', command: '/settings', expectedOutcome: 'telemetry.otelMode is remote-export and telemetry.otlpEndpoint or an OTEL_EXPORTER_OTLP_* collector endpoint is configured.', automatable: false },
    { step: 2, title: 'Check the collector', action: 'Confirm the collector at that endpoint is running and reachable from this machine.', kind: 'observe', expectedOutcome: 'The collector receives spans or metrics.', automatable: false },
  ],
  escalationCriteria: ['Spans stay missing with export on and the collector reachable'],
  tags: ['telemetry', 'export', 'otlp', 'tracing'],
};
