import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  PERMISSION_MODES,
  REASONING_EFFORTS,
  type DriverId,
  type FleetNodeRecord,
  type PermissionMode,
  type ReasoningEffort,
  type SessionRecord,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { renderAgentCockpitPane } from './tui/renderer.ts';
import { BUNDLED_TUI_THEMES, TUI_THEME_IDS } from './tui/themes.ts';

export type SlashCommandCategory = 'session' | 'model' | 'permissions' | 'fleet' | 'workspace' | 'system';

export interface SlashCommandContext {
  readonly client: GoodVibesClient;
  readonly sessionId: string;
  readonly projectId: string;
  readonly cwd: string;
  readonly nextCheckpointNum: () => number;
  readonly write: (text: string) => void;
  readonly toggleAgentPane: () => boolean;
  readonly setSessionId: (id: string) => void;
  readonly setTheme: (themeId: string) => void;
  readonly exit: () => void;
}

export interface SlashCommandDef {
  readonly name: string;
  readonly aliases?: readonly string[] | undefined;
  readonly category: SlashCommandCategory;
  readonly summary: string;
  readonly usage: string;
  /** Positional arg indices whose values are sensitive and must be masked in history/logs. */
  readonly secretArgIndices?: readonly number[] | undefined;
  readonly complete?: ((partialArgs: readonly string[]) => readonly string[]) | undefined;
  readonly run: (args: string[], ctx: SlashCommandContext) => Promise<void> | void;
}

export function defineCommand(cmd: SlashCommandDef): SlashCommandDef {
  if (!cmd.name.trim() || !cmd.summary.trim() || !cmd.usage.trim()) {
    throw new Error(`Invalid slash command definition: "${cmd.name}"`);
  }
  return Object.freeze(cmd);
}

/** Redact sensitive positional arguments before writing a slash command into history or logs. */
export function redactCommandLineForHistory(line: string, registry: ReadonlyMap<string, SlashCommandDef>): string {
  const trimmed = line.trim();
  if (!trimmed.startsWith('/')) return redactLocalText(line);
  const parts = trimmed.split(/\s+/);
  const name = parts[0]!.slice(1).toLowerCase();
  const def = registry.get(name);
  if (!def?.secretArgIndices || def.secretArgIndices.length === 0) {
    return redactLocalText(line);
  }
  const masked = [...parts];
  const minSecretPos = Math.min(...def.secretArgIndices) + 1;
  for (let pos = minSecretPos; pos < masked.length; pos += 1) {
    masked[pos] = '[REDACTED]';
  }
  return redactLocalText(masked.join(' '));
}

export function createBuiltinSlashCommands(): readonly SlashCommandDef[] {
  const commands: SlashCommandDef[] = [
    defineCommand({
      name: 'help',
      aliases: ['?'],
      category: 'system',
      summary: 'List all available slash commands',
      usage: '/help [command]',
      run(args, ctx) {
        const filter = args[0]?.replace(/^\//, '').toLowerCase();
        const list = filter
          ? commands.filter((c) => c.name === filter || c.aliases?.includes(filter))
          : commands;
        if (list.length === 0) {
          ctx.write(`No command matching "${filter}".\n`);
          return;
        }
        const lines = list.map((c) => `  /${c.name.padEnd(13)} ${c.summary} (${c.usage})`);
        ctx.write(`GoodVibes Slash Commands:\n${lines.join('\n')}\n`);
      },
    }),
    defineCommand({
      name: 'new',
      category: 'session',
      summary: 'Start a fresh chat session in the current workspace',
      usage: '/new [title]',
      async run(args, ctx) {
        const title = args.join(' ').trim() || 'New terminal chat';
        const created = await ctx.client.call<SessionRecord>('session.create', {
          projectId: ctx.projectId,
          title,
        });
        ctx.setSessionId(created.id);
        ctx.write(`Created and switched to session ${created.id} ("${created.title}").\n`);
      },
    }),
    defineCommand({
      name: 'sessions',
      aliases: ['ls'],
      category: 'session',
      summary: 'List recent sessions in the daemon',
      usage: '/sessions',
      run(_args, ctx) {
        const sessions = ctx.client.getState().sessions;
        if (sessions.length === 0) { ctx.write('No sessions found.\n'); return; }
        const lines = sessions.slice(0, 20).map((s) =>
          `  ${s.id === ctx.sessionId ? '▸' : ' '} ${s.id}  [${s.driverId}]  ${s.title} (${s.status})`,
        );
        ctx.write(`Sessions:\n${lines.join('\n')}\n`);
      },
    }),
    defineCommand({
      name: 'switch',
      aliases: ['resume'],
      category: 'session',
      summary: 'Switch active TUI session by ID',
      usage: '/switch <sessionId>',
      async run(args, ctx) {
        const id = args[0];
        if (!id) { ctx.write('Usage: /switch <sessionId>\n'); return; }
        await ctx.client.loadSessionDetail(id);
        ctx.setSessionId(id);
        ctx.write(`Switched to session ${id}.\n`);
      },
    }),
    defineCommand({
      name: 'fork',
      category: 'session',
      summary: 'Fork the active session into a new branch session',
      usage: '/fork [title]',
      async run(args, ctx) {
        const title = args.join(' ').trim() || undefined;
        const forked = await ctx.client.call<SessionRecord>('session.fork', {
          sessionId: ctx.sessionId,
          ...(title ? { title } : {}),
        });
        ctx.setSessionId(forked.id);
        ctx.write(`Forked into session ${forked.id} ("${forked.title}").\n`);
      },
    }),
    defineCommand({
      name: 'rewind',
      category: 'session',
      summary: 'Rewind conversation messages back to a message ID',
      usage: '/rewind <messageId>',
      async run(args, ctx) {
        const msgId = args[0];
        if (!msgId) { ctx.write('Usage: /rewind <messageId>\n'); return; }
        const res = await ctx.client.call<{ removedMessages: number }>('session.rewind', {
          sessionId: ctx.sessionId,
          upToMessageId: msgId,
        });
        ctx.write(`Rewound session (${res.removedMessages} messages removed).\n`);
      },
    }),
    defineCommand({
      name: 'export',
      category: 'session',
      summary: 'Export the active session as redacted Markdown or JSON',
      usage: '/export [markdown|json]',
      complete: () => ['markdown', 'json'],
      async run(args, ctx) {
        const format = args[0] === 'json' ? 'json' : 'markdown';
        const res = await ctx.client.call<{ content: string }>('session.export', {
          sessionId: ctx.sessionId,
          format,
          redactForExport: true,
        });
        ctx.write(`${res.content}\n`);
      },
    }),
    defineCommand({
      name: 'search',
      category: 'session',
      summary: 'Search across sessions and message history',
      usage: '/search <query>',
      async run(args, ctx) {
        const query = args.join(' ').trim();
        if (!query) { ctx.write('Usage: /search <query>\n'); return; }
        const res = await ctx.client.call<{
          sessions: Array<{ id: string; title: string }>;
          messages: Array<{ sessionId: string; sessionTitle: string; message: { content: string } }>;
        }>('session.search', { query, limit: 15 });
        if (res.sessions.length === 0 && res.messages.length === 0) {
          ctx.write('No matches found.\n');
          return;
        }
        for (const s of res.sessions) ctx.write(`  [session] ${s.id}: ${s.title}\n`);
        for (const m of res.messages) ctx.write(`  [msg]     ${m.sessionId} (${m.sessionTitle}): ${m.message.content.slice(0, 80)}\n`);
      },
    }),
    defineCommand({
      name: 'clear',
      category: 'session',
      summary: 'Clear the terminal viewport',
      usage: '/clear',
      run(_args, ctx) {
        ctx.write('\x1b[2J\x1b[H');
      },
    }),
    defineCommand({
      name: 'agent',
      category: 'fleet',
      summary: 'Toggle the integrated Agent/Autonomy & Fleet cockpit pane',
      usage: '/agent',
      async run(_args, ctx) {
        const open = ctx.toggleAgentPane();
        const res = await ctx.client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', {});
        ctx.write(renderAgentCockpitPane(open, res.nodes, { approvals: ctx.client.getState().approvals }));
      },
    }),
    defineCommand({
      name: 'fleet',
      category: 'fleet',
      summary: 'Show active agent fleet (--all includes background services)',
      usage: '/fleet [--all]',
      complete: () => ['--all'],
      async run(args, ctx) {
        const includeBackground = args.includes('--all');
        const res = await ctx.client.call<{ nodes: FleetNodeRecord[] }>('fleet.list', { includeBackground });
        ctx.write(renderAgentCockpitPane(true, res.nodes, { approvals: ctx.client.getState().approvals }));
      },
    }),
    defineCommand({
      name: 'delegate',
      category: 'fleet',
      summary: 'Spawn a parallel subagent task in Fleet',
      usage: '/delegate <title> :: <prompt>',
      async run(args, ctx) {
        const raw = args.join(' ');
        const sepIdx = raw.indexOf('::');
        const title = sepIdx >= 0 ? raw.slice(0, sepIdx).trim() : '';
        const prompt = sepIdx >= 0 ? raw.slice(sepIdx + 2).trim() : '';
        if (!title || !prompt) { ctx.write('Usage: /delegate <title> :: <prompt>\n'); return; }
        const res = await ctx.client.call<{ sessionId: string }>('delegate.spawn', {
          projectId: ctx.projectId,
          parentSessionId: ctx.sessionId,
          title,
          prompt,
        });
        ctx.write(`Spawned subagent session ${res.sessionId} ("${title}").\n`);
      },
    }),
    defineCommand({
      name: 'driver',
      category: 'model',
      summary: 'Switch active session AgentDriver',
      usage: `/driver <${DRIVER_IDS.join('|')}>`,
      complete: () => DRIVER_IDS,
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
      name: 'drivers',
      category: 'model',
      summary: 'Probe installation status and routing of all AgentDrivers',
      usage: '/drivers',
      async run(_args, ctx) {
        const res = await ctx.client.call<{ drivers: Array<{ id: string; displayName: string; installed: boolean; e2eTestingPaused?: boolean }> }>('drivers.status', {});
        for (const d of res.drivers) {
          ctx.write(`  ${d.installed ? '✓' : '·'} ${d.id.padEnd(13)} ${d.displayName}${d.e2eTestingPaused ? ' [E2E testing paused]' : ''}\n`);
        }
      },
    }),
    defineCommand({
      name: 'model',
      category: 'model',
      summary: 'Set or clear active session model',
      usage: '/model <provider/model|default>',
      async run(args, ctx) {
        const model = args[0];
        if (!model) { ctx.write('Usage: /model <provider/model|default>\n'); return; }
        await ctx.client.call('session.update', {
          sessionId: ctx.sessionId,
          model: model === 'default' ? null : model,
        });
        ctx.write(model === 'default' ? 'Session model reset to default.\n' : `Session model set to "${model}".\n`);
      },
    }),
    defineCommand({
      name: 'effort',
      category: 'model',
      summary: 'Set default reasoning effort level',
      usage: `/effort <${REASONING_EFFORTS.join('|')}>`,
      complete: () => REASONING_EFFORTS,
      async run(args, ctx) {
        const eff = args[0] as ReasoningEffort | undefined;
        if (!eff || !REASONING_EFFORTS.includes(eff)) {
          ctx.write(`Usage: /effort <${REASONING_EFFORTS.join('|')}>\n`);
          return;
        }
        await ctx.client.call('settings.set', { key: 'model.reasoningEffort', value: eff });
        ctx.write(`Reasoning effort set to "${eff}".\n`);
      },
    }),
    defineCommand({
      name: 'providers',
      category: 'model',
      summary: 'List all 50 built-in native model providers and configuration status',
      usage: '/providers [filter]',
      async run(args, ctx) {
        const filter = (args[0] ?? '').toLowerCase();
        const res = await ctx.client.call<{ providers: Array<{ id: string; displayName: string; configured: boolean; defaultModels: readonly string[] }> }>('providers.list', {});
        const matched = res.providers.filter((p) => !filter || p.id.includes(filter) || p.displayName.toLowerCase().includes(filter));
        for (const p of matched.slice(0, 30)) {
          ctx.write(`  [${p.configured ? 'on ' : 'off'}] ${p.id.padEnd(20)} ${p.displayName} (${p.defaultModels[0] ?? ''})\n`);
        }
        if (matched.length > 30) ctx.write(`  ...and ${matched.length - 30} more (use /providers <filter>)\n`);
      },
    }),
    defineCommand({
      name: 'mode',
      category: 'permissions',
      summary: 'Switch permission mode',
      usage: `/mode <${PERMISSION_MODES.join('|')}>`,
      complete: () => PERMISSION_MODES,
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
      name: 'rules',
      category: 'permissions',
      summary: 'List or revoke remembered permission rules',
      usage: '/rules [revoke <id>]',
      async run(args, ctx) {
        if (args[0] === 'revoke' && args[1]) {
          await ctx.client.call('permissions.rules.revoke', { id: args[1] });
          ctx.write(`Revoked permission rule ${args[1]}.\n`);
          return;
        }
        const res = await ctx.client.call<{ rules: Array<{ id: string; toolName: string; action: string; scope: string }> }>('permissions.rules.list', {});
        if (res.rules.length === 0) { ctx.write('No remembered permission rules.\n'); return; }
        for (const r of res.rules) ctx.write(`  ${r.id}  ${r.action.padEnd(5)} ${r.toolName} (${r.scope})\n`);
      },
    }),
    defineCommand({
      name: 'approve',
      category: 'permissions',
      summary: 'Approve a pending policy request',
      usage: '/approve <id> [once|session|workspace]',
      complete: () => ['once', 'session', 'workspace'],
      async run(args, ctx) {
        const id = args[0];
        if (!id) { ctx.write('Usage: /approve <id> [once|session|workspace]\n'); return; }
        const scope = args[1] === 'session' || args[1] === 'workspace' ? args[1] : 'once';
        await ctx.client.call('approval.resolve', { approvalId: id, approved: true, scope });
        ctx.write(`Approved ${id} (${scope}).\n`);
      },
    }),
    defineCommand({
      name: 'deny',
      category: 'permissions',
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
      name: 'diff',
      category: 'workspace',
      summary: 'Show Git branch status and working tree diff summary',
      usage: '/diff',
      async run(_args, ctx) {
        const st = await ctx.client.call<{ branch: string; totalAdditions: number; totalDeletions: number; files: Array<{ path: string; additions: number; deletions: number }> }>('git.status', { cwd: ctx.cwd });
        ctx.write(`Branch: ${st.branch} (+${st.totalAdditions} / -${st.totalDeletions})\n`);
        for (const f of st.files) ctx.write(`  ${f.path} (+${f.additions}/-${f.deletions})\n`);
      },
    }),
    defineCommand({
      name: 'checkpoint',
      category: 'workspace',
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
      name: 'worktrees',
      category: 'workspace',
      summary: 'List Git worktrees for the current repository',
      usage: '/worktrees',
      async run(_args, ctx) {
        const res = await ctx.client.call<{ worktrees: Array<{ branch: string; path: string; isMain: boolean }> }>('git.worktree.list', { cwd: ctx.cwd });
        for (const w of res.worktrees) ctx.write(`  ${w.branch}${w.isMain ? ' (main)' : ''} — ${w.path}\n`);
      },
    }),
    defineCommand({
      name: 'modules',
      category: 'system',
      summary: 'List or toggle opt-in modules live',
      usage: '/modules [enable|disable <id>]',
      complete: () => ['enable', 'disable'],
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
      name: 'mcp',
      category: 'system',
      summary: 'List connected out-of-process MCP servers',
      usage: '/mcp',
      async run(_args, ctx) {
        const res = await ctx.client.call<{ servers: Array<{ id: string; transport: string; toolCount: number }> }>('mcp.servers.list', {});
        if (res.servers.length === 0) { ctx.write('No MCP servers connected.\n'); return; }
        for (const s of res.servers) ctx.write(`  ${s.id} (${s.transport}) — ${s.toolCount} tools\n`);
      },
    }),
    defineCommand({
      name: 'secret',
      category: 'system',
      summary: 'Store or list encrypted secrets (value redacted in history)',
      usage: '/secret [set <key> <value>|list]',
      secretArgIndices: [2],
      complete: () => ['list', 'set'],
      async run(args, ctx) {
        if (args[0] === 'set' && args[1] && args[2]) {
          await ctx.client.call('secrets.set', { key: args[1], value: args[2] });
          ctx.write(`Stored encrypted secret "${args[1]}".\n`);
          return;
        }
        const res = await ctx.client.call<{ secrets: Array<{ key: string; scope: string }> }>('secrets.list', {});
        if (res.secrets.length === 0) { ctx.write('No stored secrets.\n'); return; }
        for (const s of res.secrets) ctx.write(`  ${s.key} (${s.scope})\n`);
      },
    }),
    defineCommand({
      name: 'memory',
      category: 'system',
      summary: 'Search persistent memory (enables mod-memory if requested)',
      usage: '/memory <query>',
      async run(args, ctx) {
        const q = args.join(' ').trim();
        const queryMemory = async (): Promise<{ memories: Array<{ id: string; title: string; content: string }> }> =>
          q
            ? ctx.client.call<{ memories: Array<{ id: string; title: string; content: string }> }>('memory.search', { query: q })
            : ctx.client.call<{ memories: Array<{ id: string; title: string; content: string }> }>('memory.list', {});
        let res: { memories: Array<{ id: string; title: string; content: string }> };
        try {
          res = await queryMemory();
        } catch (err) {
          const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
          if (msg.includes('unknown rpc') || msg.includes('unknown method') || msg.includes('method not found')) {
            await ctx.client.call('modules.setEnabled', { moduleId: 'mod-memory', enabled: true });
            res = await queryMemory();
          } else {
            throw err;
          }
        }
        if (res.memories.length === 0) { ctx.write('No memories found.\n'); return; }
        for (const m of res.memories.slice(0, 15)) ctx.write(`  [${m.id}] ${m.title}: ${m.content.slice(0, 100)}\n`);
      },
    }),
    defineCommand({
      name: 'theme',
      category: 'system',
      summary: 'List or switch terminal ANSI color theme (12 bundled + system)',
      usage: `/theme [list|${TUI_THEME_IDS.slice(0, 4).join('|')}|...]`,
      complete: () => ['list', ...TUI_THEME_IDS],
      run(args, ctx) {
        const next = args[0]?.toLowerCase();
        if (!next || next === 'list') {
          const lines = BUNDLED_TUI_THEMES.map((t) => `  ${t.id.padEnd(18)} ${t.name}`);
          ctx.write(`Themes (plus "system"):\n${lines.join('\n')}\n`);
          return;
        }
        if (!TUI_THEME_IDS.includes(next)) {
          ctx.write(`Unknown theme "${next}". Run /theme list.\n`);
          return;
        }
        ctx.setTheme(next);
        ctx.write(`Terminal theme set to "${next}".\n`);
      },
    }),
    defineCommand({
      name: 'status',
      category: 'system',
      summary: 'Show daemon connection, cursor, mode, and active session status',
      usage: '/status',
      run(_args, ctx) {
        const st = ctx.client.getState();
        ctx.write(`Connection: ${st.connection} | Cursor: ${st.cursor} | Mode: ${st.permissionMode} | Default Driver: ${st.defaultDriver} | Sessions: ${st.sessions.length}\n`);
      },
    }),
    defineCommand({
      name: 'quit',
      aliases: ['exit'],
      category: 'system',
      summary: 'Exit GoodVibes TUI',
      usage: '/quit',
      run(_args, ctx) {
        ctx.exit();
      },
    }),
  ];

  return commands;
}

export function buildSlashCommandMap(commands: readonly SlashCommandDef[]): Map<string, SlashCommandDef> {
  const map = new Map<string, SlashCommandDef>();
  for (const cmd of commands) {
    map.set(cmd.name.toLowerCase(), cmd);
    for (const alias of cmd.aliases ?? []) {
      map.set(alias.toLowerCase(), cmd);
    }
  }
  return map;
}
