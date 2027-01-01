#!/usr/bin/env bun
import '../../daemon/src/checkout-integrity.ts';
import '../../daemon/src/crash-restart-entry.ts';

const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v' || argv[0] === '-V' || argv[0] === 'version')) {
  const { CLI_VERSION } = await import('./cli/version.ts');
  process.stdout.write(`goodvibes ${CLI_VERSION}\n`);
  process.exit(0);
}

const { takeKeyboardAtOnce } = await import('./tui/key-input-buffer.ts');
const typedAhead = takeKeyboardAtOnce(argv);
const { endProgram } = await import('@goodvibes/sandbox/program-end');
const { cleanLogOutput } = await import('@goodvibes/redaction');
cleanLogOutput(endProgram);
const { runCli } = await import('./cli/runner.ts');
const { outputWritten } = await import('./cli/flush-stdout.ts');
const code = await runCli({ argv, typedAhead, openAgentPaneByDefault: true });
await outputWritten();
endProgram(code && Number(process.exitCode ?? code));
