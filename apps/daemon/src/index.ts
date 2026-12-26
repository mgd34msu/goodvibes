import './whole-checkout.ts';
import './after-a-crash.ts';

// An update of a release asks the new program for its version before it takes the place of the old one.
if (['--version', '-v', '-V', 'version'].includes(process.argv[2] ?? '')) {
  const { GOODVIBES_VERSION } = await import('@goodvibes/contracts/version');
  process.stdout.write(`goodvibes-daemon ${GOODVIBES_VERSION}\n`);
  process.exit(0);
}

const { endProgram } = await import('@goodvibes/sandbox/program-end');
const { cleanLogOutput } = await import('@goodvibes/redaction');
cleanLogOutput(endProgram);
const { resolveGoodVibesV4Home, waitBehindAnother } = await import('./supervised.ts');
await waitBehindAnother(resolveGoodVibesV4Home());
const { beginServiceStart } = await import('./service-start.ts');
const start = await beginServiceStart(resolveGoodVibesV4Home());
const { runDaemonCli } = await import('./daemon-cli.ts');
await runDaemonCli(start);
