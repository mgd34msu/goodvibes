import { defineCommand, type DescribedCommand } from './command-actions/index.js';
import type { ActionValues } from './command-actions/types.js';

export interface ReloadCommandContext {
  readonly reloadRuntime?: (() => Promise<ReloadSummary>) | undefined;
  readonly print: (text: string) => void;
  readonly renderRequest?: (() => void) | undefined;
}

export interface ReloadSummary {
  readonly plugins?: { readonly loaded: number; readonly skipped?: number | undefined } | undefined;
  readonly skills?: number | undefined;
  readonly templates?: number | undefined;
  readonly themes?: number | undefined;
  readonly hooks?: number | undefined;
  readonly warnings?: readonly string[] | undefined;
}

const RELOAD_TERMINAL_ONLY = 'Live runtime reload applies to the active terminal program.';

/**
 * `/reload` slash command shared between `goodvibes` (TUI) and `goodvibes-agent` (Agent).
 * Live-reloads plugins, skills, prompt templates, custom themes, and hooks without restarting.
 */
export function createReloadCommand<Ctx extends ReloadCommandContext>(): DescribedCommand<Ctx> {
  return defineCommand<Ctx>({
    name: 'reload',
    title: 'Reload extensions and themes',
    summary: 'Live-reload plugins, skills, prompt templates, custom themes, and hooks.',
    group: 'Tools',
    report: 'reload.all',
    actions: [
      {
        id: 'reload.all',
        label: 'Reload plugins, skills, templates, themes, and hooks',
        word: 'all',
        inputs: [],
        sentence: 'Reload plugins, skills, prompt templates, custom themes, and hooks {lasts}.',
        done: 'Reloaded runtime extensions {lasts}.',
        touches: 'this-machine',
        lasts: 'session',
        risk: 'none',
        operator: { terminalOnly: RELOAD_TERMINAL_ONLY },
        example: {},
        async run(_values: ActionValues, ctx: Ctx) {
          if (!ctx.reloadRuntime) {
            ctx.print('Reloaded local configuration (no live extension loader is attached in this session).');
            ctx.renderRequest?.();
            return;
          }
          const summary = await ctx.reloadRuntime();
          const parts: string[] = [];
          if (summary.plugins) parts.push(`${summary.plugins.loaded} plugin(s)`);
          if (summary.skills !== undefined) parts.push(`${summary.skills} skill(s)`);
          if (summary.templates !== undefined) parts.push(`${summary.templates} template(s)`);
          if (summary.themes !== undefined) parts.push(`${summary.themes} theme(s)`);
          if (summary.hooks !== undefined) parts.push(`${summary.hooks} hook(s)`);
          const lines = [
            `Reloaded ${parts.length > 0 ? parts.join(', ') : 'runtime extensions'}.`,
          ];
          for (const warning of summary.warnings ?? []) {
            lines.push(`  Warning: ${warning}`);
          }
          ctx.print(lines.join('\n'));
          ctx.renderRequest?.();
        },
      },
    ],
  });
}
