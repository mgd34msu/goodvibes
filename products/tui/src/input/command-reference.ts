/**
 * command-reference.ts, pure renderer for the generated slash-command and
 * Places reference (docs/commands-reference.md).
 *
 * The reference is generated from the live command registry (via
 * {@link categorizeBuiltinCommands} in ./commands.ts), the `/work` ledger
 * command definition (`@goodvibes/engine/terminal-shell/native/work-command`),
 * and the live Places registry (`@goodvibes/engine/terminal-shell/places`),
 * never hand-maintained. This module is deliberately side-effect free so both
 * the generator (scripts/project-surfaces.ts) and the drift-check test import
 * the same rendering logic: the committed file and a fresh render must be
 * byte-identical or the test fails.
 */
import type { SlashCommand } from './command-registry.ts';
import { categorizeBuiltinCommands } from './commands.ts';
import { actionSentence, defineCommand, linePattern, riskWords } from '@goodvibes/engine/terminal-shell/command-actions';
import { WORK_COMMAND } from '@goodvibes/engine/terminal-shell/native/work-command';
import { PLACES, type AnyPlace } from '@goodvibes/engine/terminal-shell/places';

export interface ReferenceCommand {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly usage?: string;
  readonly argsHint?: string;
  readonly description?: string;
  readonly described?: SlashCommand['described'];
}

export interface CategorizedCommand {
  readonly command: ReferenceCommand;
  readonly category: string;
}

/**
 * Collect every TUI slash command paired with its reference category:
 * all built-in commands from {@link categorizeBuiltinCommands} plus `/work`
 * (registered at runtime by the native work-ledger host). Pure and side-effect free.
 */
export function collectCommandReferenceEntries(): CategorizedCommand[] {
  const entries: CategorizedCommand[] = categorizeBuiltinCommands().map(({ command, category }) => ({
    command,
    category,
  }));
  if (!entries.some((entry) => entry.command.name === WORK_COMMAND.name)) {
    entries.push({
      command: defineCommand(WORK_COMMAND),
      category: 'Work',
    });
  }
  return entries;
}

/** Escape the pipe and backslash characters that would break a markdown table cell. */
function escapeCell(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/** Stable anchor slug for a category heading, as GitHub makes it: each space becomes a hyphen, so "Diff & Review" is diff--review. */
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s/g, '-');
}

/** Deduplicated list labels of a Place, in declaration order. */
function placeTabLabels(place: AnyPlace): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const list of place.lists) {
    if (seen.has(list.label)) continue;
    seen.add(list.label);
    labels.push(list.label);
  }
  return labels;
}

/**
 * renderCommandReferenceMarkdown, deterministic markdown for the full command
 * set and the Places menu. Categories are sorted alphabetically and commands
 * alphabetically by primary name within each category, while Places keep their
 * declared menu order, so the output depends only on the live command and
 * Places registries.
 */
export function renderCommandReferenceMarkdown(
  entries: readonly CategorizedCommand[],
  places: readonly AnyPlace[] = PLACES,
): string {
  const byCategory = new Map<string, ReferenceCommand[]>();
  for (const { command, category } of entries) {
    const list = byCategory.get(category) ?? [];
    list.push(command);
    byCategory.set(category, list);
  }

  const categories = Array.from(byCategory.keys()).sort((a, b) => a.localeCompare(b));
  const total = entries.length;

  const lines: string[] = [];
  lines.push('<!-- GENERATED FILE: DO NOT EDIT BY HAND.');
  lines.push('     Regenerate with `bun run --cwd products/tui docs:commands` (or `bun run docs:commands` inside `products/tui`).');
  lines.push('     Source of truth: the slash-command registry (products/tui/src/input/commands.ts),');
  lines.push('     the `/work` command definition (@goodvibes/engine/terminal-shell/native/work-command),');
  lines.push('     and the Places registry (@goodvibes/engine/terminal-shell/places).');
  lines.push('     Only that command rewrites it; rerun it after changing a command or place. -->');
  lines.push('');
  lines.push('# Command Reference');
  lines.push('');
  lines.push(
    `GoodVibes ships **${total}** built-in slash commands across **${categories.length}** categories ` +
      'in `goodvibes` (`products/tui/src/input/commands.ts` and the `/work` ledger host). ' +
      `Everything else lives in the **${places.length} Places** menu (\`Ctrl+G\` then \`m\`), ` +
      'where each action is a key or form on the thing it acts on.',
  );
  lines.push('');
  lines.push(
    'Every command and Place below is generated directly from the live registries, so this list is always ' +
      'complete and current. Type a command in the composer prefixed with `/`, or press `Ctrl+P` (or ' +
      '`?`, or run `/help`) to search every command and keyboard shortcut in one list.',
  );
  lines.push('');
  if (places.length > 0) {
    lines.push(`## The ${places.length} Places (\`Ctrl+G\` then \`m\`)`);
    lines.push('');
    lines.push('Most operations that used to have standalone slash commands now live in the menu:');
    lines.push('');
    lines.push('| Place | Tabs |');
    lines.push('| --- | --- |');
    for (const place of places) {
      const tabs = placeTabLabels(place).map(escapeCell).join(', ');
      lines.push(`| **${escapeCell(place.title)}** | ${tabs || 'None'} |`);
    }
    lines.push('');
  }
  lines.push('## Categories');
  lines.push('');
  for (const category of categories) {
    const count = byCategory.get(category)?.length ?? 0;
    lines.push(`- [${escapeCell(category)}](#${slug(category)}): ${count}`);
  }
  lines.push('');

  for (const category of categories) {
    const commands = (byCategory.get(category) ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
    lines.push(`## ${category}`);
    lines.push('');
    lines.push('| Command | Aliases | Usage | Description |');
    lines.push('| --- | --- | --- | --- |');
    for (const cmd of commands) {
      const name = `\`/${escapeCell(cmd.name)}\``;
      const aliases = (cmd.aliases ?? []).length > 0
        ? (cmd.aliases ?? []).map((a) => `\`/${escapeCell(a)}\``).join(', ')
        : 'None';
      const usageText = cmd.usage ?? cmd.argsHint ?? '';
      const usage = usageText ? `\`${escapeCell(usageText)}\`` : 'None';
      const description = cmd.description ? escapeCell(cmd.description) : 'None';
      lines.push(`| ${name} | ${aliases} | ${usage} | ${description} |`);
    }
    lines.push('');
    // A described command lists each action: its name, its line, what it does, and its risk.
    for (const cmd of commands) {
      const described = cmd.described;
      if (!described) continue;
      lines.push(`### /${cmd.name}: ${escapeCell(described.title)}`);
      lines.push('');
      if (described.actions.length === 0) {
        lines.push(`\`/${cmd.name}\` opens the **${escapeCell(described.title)}** Place directly; it takes no arguments.`);
        lines.push('');
        continue;
      }
      lines.push(described.actions.length === 1 && described.actions[0]!.word === ''
        ? `\`/${cmd.name}\` runs its one action; it asks for what it needs.`
        : `\`/${cmd.name}\` alone opens these actions to choose from; each asks for what it needs.`);
      lines.push('');
      lines.push('| Action | Line | What happens | Risk |');
      lines.push('| --- | --- | --- | --- |');
      for (const action of described.actions) {
        const blanks = Object.fromEntries(action.inputs.map((input) => [input.id, `<${input.label.toLowerCase()}>`]));
        lines.push(`| ${escapeCell(action.label)} | \`${escapeCell([`/${cmd.name}`, linePattern(action)].filter(Boolean).join(' '))}\` | ${escapeCell(actionSentence(action, blanks))} | ${action.risk === 'none' ? 'None' : escapeCell(riskWords(action.risk))} |`);
      }
      lines.push('');
    }
  }

  lines.push('## Related docs');
  lines.push('');
  lines.push('- [Tools and commands](tools-and-commands.md) for built-in model tools, hooks, plugins, MCP integration, and keyboard shortcuts');
  lines.push('- [CLI flags](cli-flags.md) for command-line flags and headless `goodvibes run`');
  lines.push('- [Work on the host](native-work.md) and [The native work ledger](native-work-ledger.md) for `/work` workflows');
  lines.push('- [docs/llms-full.txt](../../../docs/llms-full.txt) for the auto-generated complete reference of every slash command, CLI command, tool, setting, and operator API method');
  lines.push('');

  return `${lines.join('\n').trimEnd()}\n`;
}
