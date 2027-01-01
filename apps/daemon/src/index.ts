import './checkout-integrity.ts';
import './appimage-path.ts';
import './crash-restart-entry.ts';

// An update of a release asks the new program for its version before it takes the place of the old one.
if (['--version', '-v', '-V', 'version'].includes(process.argv[2] ?? '')) {
  const { GOODVIBES_VERSION } = await import('@goodvibes/contracts/version');
  process.stdout.write(`goodvibes-daemon ${GOODVIBES_VERSION}\n`);
  process.exit(0);
}

if (['--help', '-h', 'help'].includes(process.argv[2] ?? '')) {
  process.stdout.write([
    'goodvibes-daemon runs the GoodVibes service that the apps connect to. "goodvibes" starts it by itself.',
    '',
    '  goodvibes-daemon             Run the service in this window',
    '  goodvibes-daemon --version   Show the version',
    '  goodvibes-daemon --help      Show this text',
    '',
    'Look at, start and stop the installed service: goodvibes service status|start|stop|restart',
    '',
  ].join('\n'));
  process.exit(0);
}

const { endProgram } = await import('@goodvibes/sandbox/program-end');
const { cleanLogOutput } = await import('@goodvibes/redaction');
cleanLogOutput(endProgram);
if (process.argv[2] === '--update-app') {
  try {
    await (await import('./update-desktop-app.ts')).updateDesktopApp(process.argv[3] === 'look');
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    endProgram(1);
  }
  endProgram(0);
}
const { resolveGoodVibesV4Home, waitBehindAnother } = await import('./supervisor-detection.ts');
await waitBehindAnother(resolveGoodVibesV4Home());
const { beginServiceStart } = await import('./service-start.ts');
const start = await beginServiceStart(resolveGoodVibesV4Home());
const { runDaemonCli } = await import('./daemon-cli.ts');
await runDaemonCli(start);
