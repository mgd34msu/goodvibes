import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  PERMISSION_MODES,
  type DriverId,
  type EventEnvelope,
  type FleetNodeRecord,
  type PermissionMode,
  type SessionRecord,
} from '@goodvibes/contracts';
import { resolveGoodVibesNextHome, startDaemon, type DaemonOptions, type RunningDaemon } from '@goodvibes/daemon';
import { importFromV3 } from '@goodvibes/import-v3';
import { EventSink } from '@goodvibes/kernel';

// ---------------------------------------------------------------------------
// Declarative Slash Command Registry (`defineCommand` lifted from v3)
// ---------------------------------------------------------------------------

export interface SlashCommandContext {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
  readonly cwd: string;
  readonly nextCheckpointNum: () => number;
  readonly write: (text: string) => void;
  readonly toggleAgentPane: () => boolean;
  readonly exit: () => void;
}

export interface SlashCommandDef {
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  readonly run: (args: string[], ctx: SlashCommandContext) => Promise<void> | void;
}

export function defineCommand(cmd: SlashCommandDef): SlashCommandDef {
  return Object.freeze(cmd);
}

export function createBuiltinSlashCommands(): readonly SlashCommandDef[] {
  return [
    defineCommand({
      name: 'help',
      summary: 'List all slash commands',
      usage: '/help',
      run(_args, ctx) {
        const lines = createBuiltinSlashCommands().map((c) => `  /${c.name.padEnd(12)} ${c.summary} (${c.usage})`);
        ctx.write(`Available commands:\n${lines.join('\n')}\n`);
      },
    }),
    defineCommand({
      name: 'agent',
      summary: 'Toggle the integrated Agent/Autonomy & Fleet cockpit pane',
      usage: '/agent',
      async run(_args, ctx) {
        const open = ctx.toggleAgentPane();
        const res = await ctx.client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
        ctx.write(renderAgentCockpitPane(open, res.nodes));
      },
    }),
    defineCommand({
      name: 'fleet',
      summary: 'Show active agent fleet (--all includes background services)',
      usage: '/fleet [--all]',
      async run(args, ctx) {
        const includeBackground = args.includes('--all');
        const res = await ctx.client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground });
        ctx.write(renderAgentCockpitPane(true, res.nodes));
      },
    }),
    defineCommand({
      name: 'driver',
      summary: 'Switch active session AgentDriver',
      usage: `/driver <${DRIVER_IDS.join('|')}>`,
      async run(args, ctx) {
        const next = args[0] as DriverId | undefined;
        if (!next || !DRIVER_IDS.includes(next)) {
          ctx.write(`Usage: /driver <${DRIVER_IDS.join('|')}>\n`);
          return;
        }
        await ctx.client.call('session.update', { sessionId: ctx.sessionId, driverId: next });
        ctx.write(`Session driver switched to "${next}".\n`);
      },
    }),
    defineCommand({
      name: 'model',
      summary: 'Set active session model',
      usage: '/model <provider/model>',
      async run(args, ctx) {
        const model = args[0];
        if (!model) {
          ctx.write('Usage: /model <provider/model>\n');
          return;
        }
        await ctx.client.call('session.update', { sessionId: ctx.sessionId, model });
        ctx.write(`Session model set to "${model}".\n`);
      },
    }),
    defineCommand({
      name: 'mode',
      summary: 'Switch permission mode',
      usage: `/mode <${PERMISSION_MODES.join('|')}>`,
      async run(args, ctx) {
        const mode = args[0] as PermissionMode | undefined;
        if (!mode || !PERMISSION_MODES.includes(mode)) {
          ctx.write(`Usage: /mode <${PERMISSION_MODES.join('|')}>\n`);
          return;
        }
        await ctx.client.call('permissions.setMode', { mode });
        ctx.write(`Permission mode set to "${mode}".\n`);
      },
    }),
    defineCommand({
      name: 'modules',
      summary: 'List or toggle opt-in modules',
      usage: '/modules [enable|disable <id>]',
      async run(args, ctx) {
        if ((args[0] === 'enable' || args[0] === 'disable') && args[1]) {
          await ctx.client.call('modules.setEnabled', { moduleId: args[1], enabled: args[0] === 'enable' });
          ctx.write(`Module "${args[1]}" ${args[0]}d.\n`);
          return;
        }
        const res = await ctx.client.call<{ modules: Array<{ id: string; name: string; enabled: boolean }> }>('modules.list', {});
        const lines = res.modules.map((m) => `  [${m.enabled ? 'on ' : 'off'}] ${m.id} — ${m.name}`);
        ctx.write(`Modules:\n${lines.join('\n')}\n`);
      },
    }),
    defineCommand({
      name: 'checkpoint',
      summary: 'Create a hidden-ref git checkpoint for the current workspace',
      usage: '/checkpoint',
      async run(_args, ctx) {
        const cp = await ctx.client.call<{ id: string; commitSha: string }>('git.checkpoint.create', {
          cwd: ctx.cwd,
          sessionId: ctx.sessionId,
          turnNumber: ctx.nextCheckpointNum(),
        });
        ctx.write(`Checkpoint ${cp.id} saved (${cp.commitSha.slice(0, 8)}).\n`);
      },
    }),
    defineCommand({
      name: 'approve',
      summary: 'Approve a pending policy request',
      usage: '/approve <id> [once|session]',
      async run(args, ctx) {
        const id = args[0];
        if (!id) { ctx.write('Usage: /approve <id> [once|session]\n'); return; }
        const scope = args[1] === 'session' ? 'session' : 'once';
        await ctx.client.call('approval.resolve', { approvalId: id, approved: true, scope });
        ctx.write(`Approved ${id} (${scope}).\n`);
      },
    }),
    defineCommand({
      name: 'deny',
      summary: 'Deny a pending policy request',
      usage: '/deny <id>',
      async run(args, ctx) {
        const id = args[0];
        if (!id) { ctx.write('Usage: /deny <id>\n'); return; }
        await ctx.client.call('approval.resolve', { approvalId: id, approved: false });
        ctx.write(`Denied ${id}.\n`);
      },
    }),
    defineCommand({
      name: 'quit',
      summary: 'Exit GoodVibes TUI',
      usage: '/quit',
      run(_args, ctx) {
        ctx.exit();
      },
    }),
  ];
}

export function renderAgentCockpitPane(open: boolean, nodes: readonly FleetNodeRecord[]): string {
  if (!open) return '[Agent/Autonomy cockpit collapsed]\n';
  const header = '┌─ Agent / Autonomy & Fleet Cockpit ─────────────────────┐\n';
  const body = nodes.length === 0
    ? '│ No active subagents or external harnesses running.     │\n'
    : nodes.map((n) => `│ ● ${n.label} [${n.status}] (${n.driverId ?? n.kind})`).join('\n') + '\n';
  const footer = '└────────────────────────────────────────────────────────┘\n';
  return `${header}${body}${footer}`;
}

// ---------------------------------------------------------------------------
// Daemon Discovery & Connection
// ---------------------------------------------------------------------------

interface DiscoveryFile {
  readonly url?: string | undefined;
  readonly wsUrl: string;
  readonly token: string;
}

async function readLiveDiscovery(dataDir: string): Promise<DiscoveryFile | null> {
  const path = join(dataDir, 'daemon.json');
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DiscoveryFile>;
    if (!parsed.wsUrl || !parsed.token) return null;
    const healthUrl = parsed.url ? `${parsed.url.replace(/\/$/, '')}/health` : parsed.wsUrl.replace(/^ws/, 'http').replace(/\/ws$/, '/health');
    const resp = await fetch(healthUrl, { signal: AbortSignal.timeout(1_500) });
    if (resp.ok) return { url: parsed.url, wsUrl: parsed.wsUrl, token: parsed.token };
  } catch {
    // Stale discovery file from dead daemon
  }
  return null;
}

export interface CliRunOptions {
  readonly argv: readonly string[];
  readonly cwd?: string | undefined;
  readonly openAgentPaneByDefault?: boolean | undefined;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly standaloneDaemonOptions?: DaemonOptions | undefined;
}

export interface ParsedCliArgs {
  readonly command: 'tui' | 'run' | 'import-v3' | 'help';
  readonly prompt?: string | undefined;
  readonly output: 'text' | 'json' | 'stream-json';
  readonly standalone: boolean;
  readonly agentPane: boolean;
  readonly driver?: DriverId | undefined;
  readonly model?: string | undefined;
  readonly sourceDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export function parseCliArgs(argv: readonly string[], defaultAgentPane = false): ParsedCliArgs {
  const args = [...argv];
  let command: ParsedCliArgs['command'] = 'tui';
  let output: ParsedCliArgs['output'] = 'text';
  let standalone = false;
  let agentPane = defaultAgentPane;
  let driver: DriverId | undefined;
  let model: string | undefined;
  let sourceDir: string | undefined;
  let timeoutMs: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--help' || a === '-h') return { command: 'help', output, standalone, agentPane };
    if (a === '--standalone') { standalone = true; continue; }
    if (a === '--agent') { agentPane = true; continue; }
    if (a === '--output' && args[i + 1]) {
      const v = args[++i]!;
      if (v === 'text' || v === 'json' || v === 'stream-json') output = v;
      continue;
    }
    if (a === '--driver' && args[i + 1]) { driver = args[++i]! as DriverId; continue; }
    if (a === '--model' && args[i + 1]) { model = args[++i]!; continue; }
    if (a === '--source' && args[i + 1]) { sourceDir = args[++i]!; continue; }
    if (a === '--timeout' && args[i + 1]) { timeoutMs = Number.parseInt(args[++i]!, 10) * 1000; continue; }
    positional.push(a);
  }

  if (positional[0] === 'run') {
    command = 'run';
    positional.shift();
  } else if (positional[0] === 'import-v3') {
    command = 'import-v3';
    positional.shift();
  }

  return {
    command,
    prompt: positional.length > 0 ? positional.join(' ') : undefined,
    output,
    standalone,
    agentPane,
    driver,
    model,
    sourceDir,
    timeoutMs,
  };
}

/**
 * Unified GoodVibes CLI entry point (`goodvibes` + `goodvibes-agent` alias).
 * - `goodvibes` -> Interactive streaming TUI (daemon-backed over WS, or `--standalone`)
 * - `goodvibes-agent` / `goodvibes --agent` -> Interactive TUI with Agent/Autonomy cockpit open
 * - `goodvibes run <prompt> [--output text|json|stream-json] [--standalone]` -> Scriptable headless run
 * - `goodvibes import-v3 [--source <dir>]` -> Read-only one-way migration from `~/.goodvibes`
 */
export async function runCli(options: CliRunOptions): Promise<number> {
  const out = options.stdout ?? ((s: string) => { process.stdout.write(s); });
  const errOut = options.stderr ?? ((s: string) => { process.stderr.write(s); });
  const cwd = options.cwd ?? process.cwd();
  const parsed = parseCliArgs(options.argv, options.openAgentPaneByDefault ?? false);

  if (parsed.command === 'help') {
    out(
      [
        'GoodVibes v4 — Unified Terminal Coding & Autonomy CLI',
        '',
        'Usage:',
        '  goodvibes [--agent] [--standalone] [--driver <id>] [--model <id>]',
        '  goodvibes run "<prompt>" [--output text|json|stream-json] [--standalone] [--driver <id>] [--model <id>]',
        '  goodvibes import-v3 [--source ~/.goodvibes]',
        '',
      ].join('\n'),
    );
    return 0;
  }

  const dataDir = options.standaloneDaemonOptions?.dataDir ?? resolveGoodVibesNextHome();

  if (parsed.command === 'import-v3') {
    const sink = new EventSink(join(dataDir, 'goodvibes.db'));
    try {
      const report = importFromV3({ sourceDir: parsed.sourceDir, sink });
      out(`${JSON.stringify(report, null, 2)}\n`);
      return 0;
    } finally {
      sink.close();
    }
  }

  let embeddedDaemon: RunningDaemon | null = null;
  let wsUrl: string;
  let token: string;

  if (parsed.standalone) {
    embeddedDaemon = await startDaemon({
      port: 0,
      writeDiscoveryFile: false,
      ...options.standaloneDaemonOptions,
    });
    wsUrl = embeddedDaemon.wsUrl;
    token = embeddedDaemon.token;
  } else {
    const existing = await readLiveDiscovery(dataDir);
    if (existing) {
      wsUrl = existing.wsUrl;
      token = existing.token;
    } else {
      embeddedDaemon = await startDaemon({
        port: 0,
        dataDir,
        ...options.standaloneDaemonOptions,
      });
      wsUrl = embeddedDaemon.wsUrl;
      token = embeddedDaemon.token;
    }
  }

  const client = new GoodVibesClient({ wsUrl, token, reconnect: false });
  try {
    await client.connect();
    const project = await client.call<{ id: string }>('project.upsert', {
      name: basename(cwd) || 'workspace',
      path: cwd,
    });
    const session = await client.call<SessionRecord>('session.create', {
      projectId: project.id,
      title: parsed.prompt ? parsed.prompt.slice(0, 48) : 'Terminal session',
      ...(parsed.driver ? { driverId: parsed.driver } : {}),
      ...(parsed.model ? { model: parsed.model } : {}),
    });

    if (parsed.command === 'run') {
      if (!parsed.prompt) {
        errOut('Error: `goodvibes run` requires a prompt.\n');
        return 2;
      }
      return await executeHeadlessRun(client, session.id, parsed, out, errOut);
    }

    // Interactive streaming TUI loop
    let agentPaneOpen = parsed.agentPane;
    let checkpointCounter = 0;
    const slashMap = new Map(createBuiltinSlashCommands().map((c) => [c.name, c]));
    out(`GoodVibes v4 connected (${session.driverId}) — type /help or /agent\n`);
    if (agentPaneOpen) {
      const f = await client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
      out(renderAgentCockpitPane(true, f.nodes));
    }

    client.subscribeEvents((env) => {
      if (env.sessionId && env.sessionId !== session.id) return;
      if (env.event.type === 'turn.delta') out(env.event.delta);
      else if (env.event.type === 'turn.tool_call') out(`\n  ◌ ${env.event.tool.label}\n`);
      else if (env.event.type === 'approval.requested') {
        const a = env.event.approval;
        out(`\n  [Approval ${a.id}] ${a.summary} — run /approve ${a.id} or /deny ${a.id}\n`);
      }
      else if (env.event.type === 'turn.completed') out('\n');
      else if (env.event.type === 'turn.failed') errOut(`\nError: ${env.event.error}\n`);
    });

    await new Promise<void>((resolveLoop) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'gv> ' });
      rl.prompt();
      rl.on('line', (line) => {
        void (async () => {
          try {
            const trimmed = line.trim();
            if (!trimmed) { rl.prompt(); return; }
            if (trimmed.startsWith('/')) {
              const [cmdName, ...rest] = trimmed.slice(1).split(/\s+/);
              const cmd = cmdName ? slashMap.get(cmdName) : undefined;
              if (!cmd) {
                out(`Unknown command "/${cmdName ?? ''}". Try /help.\n`);
              } else {
                await cmd.run(rest, {
                  client,
                  sessionId: session.id,
                  cwd,
                  nextCheckpointNum: () => ++checkpointCounter,
                  write: out,
                  toggleAgentPane: () => { agentPaneOpen = !agentPaneOpen; return agentPaneOpen; },
                  exit: () => rl.close(),
                });
              }
            } else {
              await client.call('turn.send', { sessionId: session.id, content: trimmed });
            }
          } catch (err) {
            errOut(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
          }
          rl.prompt();
        })();
      });
      rl.on('close', () => resolveLoop());
    });
    return 0;
  } finally {
    client.disconnect();
    if (embeddedDaemon) await embeddedDaemon.stop();
  }
}

async function executeHeadlessRun(
  client: GoodVibesClient,
  sessionId: string,
  parsed: ParsedCliArgs,
  out: (s: string) => void,
  errOut: (s: string) => void,
): Promise<number> {
  return new Promise<number>((resolveRun) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      unsub();
      unsubState();
      resolveRun(code);
    };

    const unsubState = client.subscribeState((st) => {
      if (st.connection === 'disconnected' && !settled) {
        errOut('Daemon connection lost during headless run.\n');
        finish(1);
      }
    });

    if (parsed.timeoutMs && parsed.timeoutMs > 0) {
      timer = setTimeout(() => {
        void client.call('turn.cancel', { sessionId }).catch(() => {});
        errOut('Timed out waiting for turn completion.\n');
        finish(124);
      }, parsed.timeoutMs);
    }

    const unsub = client.subscribeEvents((env: EventEnvelope) => {
      if (env.sessionId && env.sessionId !== sessionId) return;
      if (parsed.output === 'stream-json') {
        out(`${JSON.stringify(env)}\n`);
      } else if (parsed.output === 'text' && env.event.type === 'turn.delta') {
        out(env.event.delta);
      }

      if (env.event.type === 'approval.requested') {
        // Headless runs cannot prompt interactively; deny cleanly instead of hanging.
        void client.call('approval.resolve', {
          approvalId: env.event.approval.id,
          approved: false,
          reason: 'Headless run requires explicit permission mode or pre-approval',
        }).catch(() => {});
      } else if (env.event.type === 'turn.completed') {
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ ok: true, sessionId, content: env.event.content })}\n`);
        } else if (parsed.output === 'text') {
          out('\n');
        }
        finish(0);
      } else if (env.event.type === 'turn.cancelled') {
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ ok: false, cancelled: true, sessionId, content: env.event.partialContent })}\n`);
        }
        finish(130);
      } else if (env.event.type === 'turn.failed') {
        if (parsed.output === 'json') {
          out(`${JSON.stringify({ ok: false, sessionId, error: env.event.error })}\n`);
        } else {
          errOut(`Error: ${env.event.error}\n`);
        }
        finish(1);
      }
    });

    void client.call('turn.send', { sessionId, content: parsed.prompt! }).catch((e: unknown) => {
      errOut(`${e instanceof Error ? e.message : String(e)}\n`);
      finish(1);
    });
  });
}
