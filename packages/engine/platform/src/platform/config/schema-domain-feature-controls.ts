/**
 * schema-domain-feature-controls.ts, ConfigSetting entries for per-feature
 * enablement and mode keys that live in domains declared elsewhere
 * (schema-domain-core.ts / schema-domain-runtime.ts own the defaults; this
 * file only contributes the schema entries, keeping those files under their
 * line ceilings). Every platform capability is a first-class domain setting;
 * the runtime derives its internal gates from these keys (see
 * runtime/feature-flags/feature-settings.ts for the bindings).
 */
import type { ConfigSettingRow } from './schema-types.js';
import { intRange, numRange } from './schema-shared.js';

export const featureControlSettings: ConfigSettingRow[] = [
  {
    key: 'permissions.engine',
    label: 'Permission engine',
    appliesWhen: 'restart',
    type: 'enum',
    description:
      'Permission evaluator: baseline (default) or policy-engine (the redesigned layered model with granular tool-level, path-level, and parameter-level rules). Restart to apply. Default baseline until divergence evidence from the shadow simulation clears the gate.',
    enumValues: ['baseline', 'policy-engine'],
  },
  {
    key: 'permissions.simulation',
    label: 'Rule simulation',
    appliesWhen: 'restart',
    type: 'boolean',
    description:
      'Run the candidate permission evaluator beside the active one, recording divergence without changing enforcement. Default on so divergence evidence accumulates before stricter enforcement is considered; it never blocks tool execution by itself. Restart to apply.',
  },
  {
    key: 'permissions.divergenceDashboard',
    label: 'Divergence dashboard',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Aggregate permission-evaluator divergence by tool/prefix/mode, expose trend history in diagnostics, and block enforce-mode transitions while the divergence rate exceeds permissions.divergenceThreshold. Turn off to fall back to warn mode (no gate enforcement).',
  },
  {
    key: 'permissions.commandParser',
    label: 'Command parser',
    appliesWhen: 'now',
    type: 'enum',
    description:
      'Shell parse before an exec command runs: ast (default) parses the command into segments and refuses one in which a segment has nothing to run, naming it; a command the parser cannot read runs as the permission gate decided. flat skips the parse. The permission gate decides risk, including the catastrophic-command block, identically in both modes.',
    enumValues: ['ast', 'flat'],
  },
  {
    key: 'behavior.toolResultReconciliation',
    label: 'Unanswered tool calls',
    appliesWhen: 'now',
    type: 'enum',
    description:
      'What happens to dangling tool-call state at turn end: reconcile (default, synthetic error results are injected and a reconciliation event emitted, preventing silent conversation corruption) or warn-only (log a warning without injecting results).',
    enumValues: ['reconcile', 'warn-only'],
  },
  {
    key: 'provider.localContextIngestion',
    label: 'Local context size',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Uses the context size a local model\'s server reports, so the conversation is shortened at the right point for that model. Turn off to use only explicitly configured or static limits.',
  },
  {
    key: 'planner.showPlanFirst',
    label: 'Preview plan first',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Off: a piece of work you ask for has its plan written and run, and you can open the plan in Work at any time. On: its plan waits in Work, where you can change, reorder or take out steps or have it written again, then approve it (that starts the work) or throw it away.',
  },
  {
    key: 'tools.outputSchemaFingerprints',
    label: 'Mark tool results with their shape',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Append _meta.outputSchemaFingerprint (exact sorted result key names) and _meta.schemaShapeId to results from the find, analyze, and inspect tools, enabling schema drift detection. Default off.',
  },
  {
    key: 'telemetry.otelMode',
    label: 'Record traces of what GoodVibes does',
    appliesWhen: 'restart',
    type: 'enum',
    description:
      'OpenTelemetry instrumentation: off (default, no OTel SDK initialization; a daemon left at the default records spans in-process so its telemetry traces list answers, and setting off explicitly turns that off too), in-process (spans for LLM calls, turns, tool calls, agents, tasks, plugins, MCP servers, transport, permission checks, sessions, compaction and health cascades, recorded and exported in-process only; a turn span records the prompt length, not its text), or remote-export (additionally export spans to /v1/traces, periodic live metrics to /v1/metrics on telemetry.otlpMetricsIntervalMs, and opt-in redacted logs to /v1/logs when telemetry.otlpLogsEnabled or OTEL_EXPORTER_OTLP_LOGS_ENDPOINT is set, as OTLP/HTTP JSON to your collector configured by OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, OTEL_EXPORTER_OTLP_ENDPOINT, or telemetry.otlpEndpoint). Changes require a restart.',
    enumValues: ['off', 'in-process', 'remote-export'],
  },
  {
    key: 'runtime.unifiedTasks',
    label: 'Track tasks in one list',
    appliesWhen: 'restart',
    type: 'boolean',
    description:
      'The unified RuntimeTask interface used for task tracking across all subsystems (exec, agent, acp, scheduler, daemon, mcp, plugin, integration), including the tasks of the Work place and operator interventions (cancel/pause/resume/retry). Restart to apply. Default on. Set false to turn the runtime task manager off.',
  },
  {
    key: 'runtime.pluginLifecycle',
    label: 'Report plugin status',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Publishes each plugin\'s lifecycle (loading, loaded, active, error, unloading, disabled, with the reason) as plugin events: the runtime store\'s plugin view, automation triggers on plugin loaded or failed, and tracing read them. Read at each event, so a change applies at once. Off: plugins load, run and unload the same, and nothing is reported. Default on.',
  },
  {
    key: 'runtime.mcpLifecycle',
    label: 'Reconnect MCP servers automatically',
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Reconnect an MCP server automatically when its connect fails or its process exits: exponential back-off from 1 s to 30 s, at most 5 attempts, then the server stays disconnected and a call to it says why and to run /mcp reload. Each server\'s state (connecting, connected, degraded, reconnecting, disconnected) shows in /mcp servers, the MCP workspace, the mcp tool and the health view. Read each time a server drops, so a change applies to the next drop. Default on. Off: a server that drops stays disconnected until /mcp reload.',
  },
  {
    key: 'runtime.toolBudget.enforced',
    label: "Limit each tool call's time, tokens and cost",
    appliesWhen: 'now',
    type: 'boolean',
    description:
      'Enforce per-call budgets on tool execution: wall-clock, token, and cost limits (runtime.toolBudget.maxMs/maxTokens/maxCostUsd). The wall-clock limit stops a call when it is reached and tells the model what it was stopped by. A call that finishes anyway, or finishes over its token or cost limit (known only when the tool returns), is reported to the model as succeeded, with its output and a note naming the limit it went over; token and cost apply only to tools that report tokenCount or costUsd.',
  },
  {
    key: 'runtime.toolBudget.maxMs',
    label: 'Longest a tool call may run (ms, 0 for no limit)',
    type: 'number',
    description:
      'Wall-clock budget (ms) for one tool call when runtime.toolBudget.enforced is true: the call is stopped when it is reached. 0 = unlimited.',
    ...intRange(0, 24 * 60 * 60 * 1000),
  },
  {
    key: 'runtime.toolBudget.maxTokens',
    label: 'Most tokens a tool call may use (0 for no limit)',
    type: 'number',
    description:
      'Token budget for one tool call when runtime.toolBudget.enforced is true, checked when the tool returns against the tokenCount the result reports. 0 = unlimited.',
    ...intRange(0, 100_000_000),
  },
  {
    key: 'runtime.toolBudget.maxCostUsd',
    label: 'Most a tool call may cost (USD, 0 for no limit)',
    type: 'number',
    description:
      'Cost budget (USD) for one tool call when runtime.toolBudget.enforced is true, checked when the tool returns against the costUsd the result reports. 0 = unlimited.',
    ...numRange(0, 1_000_000),
  },
  {
    key: 'notifications.adaptiveSuppression',
    label: 'Quiet repeated notifications',
    appliesWhen: 'restart',
    type: 'boolean',
    description:
      'When many notifications of one kind arrive close together, lets the first few toast and holds repeats past notifications.burstThreshold off the screen into the notification history entry (instead of toasting each). Critical, milestone, and alert notifications are always exempt. Turn off to let repeats toast as their level and print level allow. Read when the app starts.',
  },
  {
    key: 'notifications.burstThreshold',
    label: 'Repeats shown before notifications go quiet',
    appliesWhen: 'restart',
    type: 'number',
    description:
      'How many notifications of one kind may toast in one collapse window before repeats are held off the screen into the notification history entry (when notifications.adaptiveSuppression is on). The window follows the print level (behavior.hitlMode: 5 s quiet, 2 s balanced, 0.5 s operator) and runs from the first notification, so a steady trickle cannot keep one open. Critical, milestone and alert notifications never collapse. Read when the app starts.',
    ...intRange(1, 10_000),
  },
  {
    key: 'notifications.pushApproval',
    label: 'Notify your devices when something needs approval',
    type: 'boolean',
    description:
      'Sends a push to your paired devices when something is waiting for your approval. On by default, the toggle exists to silence the class, never as a prerequisite for it to work. Read live per event.',
  },
  {
    key: 'notifications.pushNeedsInput',
    label: 'Notify your devices when an agent needs you',
    type: 'boolean',
    description:
      'Sends a push to your paired devices when an agent is waiting for you, unless you are already looking. On by default; the toggle only silences. Read live per event.',
  },
  {
    key: 'notifications.pushCompletion',
    label: 'Notify your devices when work finishes',
    type: 'boolean',
    description:
      'Sends a push to your paired devices when a run you follow finishes, fails or is stopped. On by default with zero setup; the toggle only silences. Read live per event.',
  },
  {
    key: 'notifications.blockedEscalationGraceMs',
    label: 'Notify your devices when an agent has waited this long (ms)',
    type: 'number',
    description:
      'How long an agent waiting for you may wait before your devices get a push, even while a screen is open. Presence (an open TUI, a heartbeat) suppresses only the immediate push, never this escalation, a process being attended is not a human answer. A real interaction that clears the block cancels the escalation. Read live when a block is first tracked.',
    ...intRange(0, 24 * 60 * 60 * 1000),
  },
  {
    key: 'notifications.blockedEscalationFollowUpMs',
    label: 'Remind again every (ms)',
    type: 'number',
    description:
      'Time between reminders after that first push, while the agent is still waiting for you. Read live per reminder.',
    ...intRange(0, 24 * 60 * 60 * 1000),
  },
  {
    key: 'notifications.blockedEscalationMaxFollowUps',
    label: 'Most reminders (0 for none)',
    type: 'number',
    description:
      'Most reminders after that first push (0 sends the one push and no reminders). Keeps a long-unanswered block from becoming an unbounded stream of pushes.',
    ...intRange(0, 100),
  },
];
