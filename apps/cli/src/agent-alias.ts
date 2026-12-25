#!/usr/bin/env bun
import { CLI_VERSION } from './cli/version.ts';

const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v' || argv[0] === '-V' || argv[0] === 'version')) {
  process.stdout.write(`goodvibes ${CLI_VERSION}\n`);
  process.exit(0);
}

const { cleanLogOutput } = await import('@goodvibes/redaction');
cleanLogOutput();
const { runCli } = await import('./cli/runner.ts');
const { outputWritten } = await import('./cli/output-written.ts');
const code = await runCli({ argv, openAgentPaneByDefault: true });
await outputWritten();
process.exit(code);
