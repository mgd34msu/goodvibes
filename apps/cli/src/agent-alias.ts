#!/usr/bin/env bun
import '../../daemon/src/whole-checkout.ts';
import '../../daemon/src/after-a-crash.ts';

const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === '--version' || argv[0] === '-v' || argv[0] === '-V' || argv[0] === 'version')) {
  const { CLI_VERSION } = await import('./cli/version.ts');
  process.stdout.write(`goodvibes ${CLI_VERSION}\n`);
  process.exit(0);
}

const { takeKeyboardAtOnce } = await import('./tui/typed-ahead.ts');
const typedAhead = takeKeyboardAtOnce(argv);
const { endProgram } = await import('@goodvibes/sandbox/program-end');
const { cleanLogOutput } = await import('@goodvibes/redaction');
cleanLogOutput(endProgram);
const { runCli } = await import('./cli/runner.ts');
const { outputWritten } = await import('./cli/output-written.ts');
const code = await runCli({ argv, typedAhead, openAgentPaneByDefault: true });
await outputWritten();
endProgram(code && Number(process.exitCode ?? code));
