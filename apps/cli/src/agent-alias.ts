#!/usr/bin/env bun
import { CLI_VERSION } from './cli/version.ts';
import { takeKeyboardAtOnce } from './tui/typed-ahead.ts';

const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v' || argv[0] === '-V' || argv[0] === 'version')) {
  process.stdout.write(`goodvibes ${CLI_VERSION}\n`);
  process.exit(0);
}

const typedAhead = takeKeyboardAtOnce(argv);
const { cleanLogOutput } = await import('@goodvibes/redaction');
cleanLogOutput();
const { runCli } = await import('./cli/runner.ts');
const code = await runCli({ argv, typedAhead, openAgentPaneByDefault: true });
process.exit(code);
