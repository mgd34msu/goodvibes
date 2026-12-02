import { cliUsageRefusalResult, parseNativeShellCli, shellMetadataResult } from '@goodvibes/engine/terminal-shell/cli-entrypoint';
import { parseWithCatalog } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { GOODVIBES_CLI_CATALOG } from '@goodvibes/engine/terminal-shell/cli-command-catalog';
import { renderCompletion } from './completion.ts';
import { renderGoodVibesCommandHelp, renderGoodVibesHelp, renderGoodVibesUsageLine, renderGoodVibesVersion } from './help.ts';

export type MetadataCliResult = { readonly stdout?: string; readonly stderr?: string; readonly exitCode: number };

/** Preserve the normal CLI parser and help precedence without runtime setup. */
export function metadataCliResult(argv: readonly string[], binary = 'goodvibes'): MetadataCliResult | null {
  // `host`, `acp`, and `docs` are parsed by their own commands (each answers its own
  // --help); the shared parser would refuse them.
  if (argv[0] === 'host' || argv[0] === 'acp' || argv[0] === 'docs') return null;
  const { cli } = parseNativeShellCli(argv, binary, (args, name) => parseWithCatalog(args, GOODVIBES_CLI_CATALOG, name));
  // A `run` asking for JSON gets its refusal as the run's final frame, from the CLI entry.
  if (cli.errors.length > 0) return cliUsageRefusalResult(cli, cli.errors, renderGoodVibesUsageLine(cli, binary)) ?? null;
  return shellMetadataResult(cli, binary, {
    help: renderGoodVibesHelp,
    commandHelp: renderGoodVibesCommandHelp,
    version: renderGoodVibesVersion,
    completion: renderCompletion,
  });
}
