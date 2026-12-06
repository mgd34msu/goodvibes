import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { splitCommandOption } from '@goodvibes/engine/terminal-shell/cli-arguments';
import { cliCommandRefusal } from '@goodvibes/engine/terminal-shell/cli-output';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import type { CliCommandRuntime } from './management.ts';
import { pairAgentHostWithCode, unpairAgentHost } from '../runtime/agent-host-pairing.ts';

import { formatSetupPairing } from '../runtime/setup-pairing-presentation.ts';
export { formatSetupPairing } from '../runtime/setup-pairing-presentation.ts';

export interface SetupPairingTerminal {
  readonly interactive: boolean;
  write(text: string): void;
  question(text: string, signal: AbortSignal): Promise<string>;
}

function writeSetupRefusal(runtime: CliCommandRuntime, kind: string, text: string, terminal?: SetupPairingTerminal): number {
  const refusal = cliCommandRefusal(runtime.cli, kind, text);
  if (runtime.cli.flags.outputFormat === 'json') {
    if (terminal) terminal.write(refusal.output);
    else process.stdout.write(`${refusal.output}\n`);
  } else {
    console.error(text);
  }
  return refusal.exitCode;
}

/**
 * `goodvibes-agent setup unpair`: forget the stored device credential for the selected host, or an earlier attempt
 * whose reply was lost. Local only; exit 0 when it was forgotten, 1 otherwise.
 */
export async function runSetupUnpairCommand(runtime: CliCommandRuntime): Promise<number> {
  if (runtime.cli.commandArgs.length > 1 || (runtime.cli.literalArgs?.length ?? 0) > 0) {
    return writeSetupRefusal(
      runtime,
      'usage',
      'Usage: goodvibes-agent setup unpair. It forgets the device credential stored for the selected host (daemon.connectedHost.url, or the daemon on this machine).',
    );
  }
  const result = await unpairAgentHost({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory });
  process.stdout.write(`${runtime.cli.flags.outputFormat === 'json' ? JSON.stringify(result) : formatSetupPairing(result)}\n`);
  return result.status === 'cleared' ? 0 : 1;
}

/** Read a secret pairing code from a terminal without echoing it to stdout or scrollback. */
export async function readHiddenPairingCode(
  prompt: string,
  signal: AbortSignal,
  onInterrupt: () => void,
  streams: { readonly input?: NodeJS.ReadableStream; readonly promptOutput?: NodeJS.WritableStream } = {},
): Promise<string> {
  if (signal.aborted) return '';
  const input = streams.input ?? process.stdin;
  const promptOutput = streams.promptOutput ?? process.stderr;
  promptOutput.write(prompt);
  const swallow = new Writable({ write: (_chunk, _encoding, done) => done() });
  const reader = createInterface({ input, output: swallow, terminal: true });
  reader.on('SIGINT', onInterrupt);
  reader.on('close', onInterrupt);
  try {
    return await reader.question('', { signal });
  } finally {
    reader.removeListener('SIGINT', onInterrupt);
    reader.removeListener('close', onInterrupt);
    reader.close();
    promptOutput.write('\n');
  }
}

/**
 * `goodvibes-agent setup pair --with-code`: the owner's own pairing of this Agent as their device (gate-review-6 G1). They
 * start it in their signed-in web UI (Devices and network, Pair something, "Show the sign-in code once") and type or
 * paste the code here; it is read from the terminal (never an argument, which other processes can read), and the
 * host must confirm it as a device of the owner's.
 */
async function runSetupPairWithCode(runtime: CliCommandRuntime, name: string, terminal?: SetupPairingTerminal): Promise<number> {
  const json = runtime.cli.flags.outputFormat === 'json';
  const interactive = terminal?.interactive ?? Boolean(process.stdin.isTTY && (json ? process.stderr.isTTY : (process.stderr.isTTY || process.stdout.isTTY)));
  if (!interactive) {
    return writeSetupRefusal(
      runtime,
      'usage',
      'Pairing with a code is typed in a terminal: run goodvibes-agent setup pair --with-code there. Nothing was changed.',
      terminal,
    );
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const write = terminal?.write ?? ((text: string) => { process.stdout.write(`${text}\n`); });
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    const prompt = 'In your signed-in web UI: Devices and network, Pair something, then "Show the sign-in code once". Type or paste that code here (Enter alone cancels): ';
    const code = terminal
      ? await terminal.question(prompt, controller.signal)
      : await readHiddenPairingCode(prompt, controller.signal, interrupt);
    if (controller.signal.aborted) {
      const text = 'Pairing interrupted. Run goodvibes-agent setup pair --with-code again to see where it got to.';
      write(json ? cliCommandRefusal(runtime.cli, 'interrupted', text).output : text);
      return 130;
    }
    if (!code.trim()) {
      const text = 'Pairing cancelled. Nothing was changed.';
      write(json ? cliCommandRefusal(runtime.cli, 'cancelled', text).output : text);
      return 2;
    }
    const result = await pairAgentHostWithCode({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory }, code, name, controller.signal);
    write(json ? JSON.stringify(result, null, 2) : formatSetupPairing(result));
    return controller.signal.aborted ? 130 : result.status === 'paired' ? 0 : result.status === 'cancelled' ? 2 : 1;
  } catch (error) {
    if (controller.signal.aborted) {
      const text = 'Pairing interrupted. Run goodvibes-agent setup pair --with-code again to see where it got to.';
      write(json ? cliCommandRefusal(runtime.cli, 'interrupted', text).output : text);
      return 130;
    }
    const text = `Pairing failed: ${summarizeError(error)}`;
    write(json ? cliCommandRefusal(runtime.cli, 'pairing_failed', text).output : text);
    return 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}

/** `goodvibes-agent setup pair [--name <device-name>] --with-code`: the one way this Agent is paired as a device. */
export async function runSetupPairingCommand(runtime: CliCommandRuntime, terminal?: SetupPairingTerminal): Promise<number> {
  const usageLine = 'Usage: goodvibes-agent setup pair [--name <device-name>] --with-code. It pairs this Agent as your own device with the sign-in code your signed-in web UI shows (Devices and network, Pair something, "Show the sign-in code once"). The daemon on this machine needs no pairing.';
  if ((runtime.cli.literalArgs?.length ?? 0) > 0) {
    return writeSetupRefusal(runtime, 'usage', usageLine, terminal);
  }
  const args = optionArgsOf(runtime.cli).slice(1);
  let name = 'GoodVibes Agent'; let named = false; let withCode = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--with-code' && !withCode) { withCode = true; continue; }
    const option = splitCommandOption(arg ?? '');
    if (option.name === '--name' && !named) {
      if (option.value !== undefined && option.value.trim().length > 0) { named = true; name = option.value.trim(); continue; }
      if (option.value === undefined && args[index + 1] !== undefined && args[index + 1]!.trim().length > 0 && !args[index + 1]!.startsWith('--')) { named = true; name = args[++index]!.trim(); continue; }
    }
    withCode = false;
    break;
  }
  if (!withCode) {
    return writeSetupRefusal(runtime, 'usage', usageLine, terminal);
  }
  return runSetupPairWithCode(runtime, name, terminal);
}
