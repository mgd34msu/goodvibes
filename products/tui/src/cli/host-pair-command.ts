import { GOODVIBES_TUI_SURFACE_ROOT } from '../config/surface.ts';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { TuiConfigManager } from '../config/host-settings.ts';
import { applyRuntimeConfigValue } from '@goodvibes/engine/terminal-shell';
import { splitCommandOption } from '@goodvibes/engine/terminal-shell/cli-arguments';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { canonicalizePairingHost } from '../runtime/tui-host-credential-store.ts';
import { formatTuiHostPairing, pairTuiHostWithCode, unpairTuiHost } from '../runtime/tui-host-pairing.ts';

export const TUI_HOST_PAIR_HELP = 'Usage: goodvibes host pair [--url <exact-origin>] [--name <device-name>] | goodvibes host unpair [--url <exact-origin>]. pair reads the sign-in code your own signed-in screen shows (Devices and network, Pair something, "Show the sign-in code once") and keeps it as this terminal\'s key for the host. unpair forgets the stored device credential for the host, or an earlier attempt whose reply was lost.';
export interface TuiHostPairingTerminal {
  readonly interactive: boolean;
  write(text: string): void;
  question(text: string, signal: AbortSignal): Promise<string>;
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

/** This standalone route exits before ordinary startup, onboarding, daemon
 * adoption, generic command dispatch, or any model/tool runtime is created.
 */
export async function runTuiHostCommand(
  args: readonly string[],
  roots: { readonly homeDirectory: string; readonly defaultWorkingDirectory: string },
  terminal?: TuiHostPairingTerminal,
): Promise<number> {
  const controller = new AbortController(); const interrupt = () => controller.abort();
  const io = terminal ?? {
    interactive: Boolean(process.stdin.isTTY && (process.stderr.isTTY || process.stdout.isTTY)),
    write: (text: string) => { process.stdout.write(`${text}\n`); },
    question: (text: string, signal: AbortSignal) => readHiddenPairingCode(text, signal, interrupt),
  };
  let name = 'GoodVibes TUI'; let url: string | undefined;
  const seen = new Set<string>();
  const ddIndex = args.indexOf('--');
  const optionTokens = ddIndex >= 0 ? args.slice(0, ddIndex) : args;
  const literalTokens = ddIndex >= 0 ? args.slice(ddIndex + 1) : [];
  if (
    args.length === 0
    || optionTokens.some((arg) => arg === '--help' || arg === '-h')
    || (optionTokens.length === 1 && literalTokens.length === 0 && optionTokens[0] === 'help')
  ) {
    io.write(TUI_HOST_PAIR_HELP);
    return 0;
  }
  let subcommand: 'pair' | 'unpair' | undefined;
  let hasName = false;
  for (let index = 0; index < optionTokens.length; index++) {
    const arg = optionTokens[index]!;
    if (!arg.startsWith('-')) {
      if (subcommand === undefined && (arg === 'pair' || arg === 'unpair')) {
        subcommand = arg;
        continue;
      }
      io.write(TUI_HOST_PAIR_HELP);
      return 2;
    }
    const option = splitCommandOption(arg);
    if ((option.name === '--url' || option.name === '--name') && !seen.has(option.name)) {
      seen.add(option.name);
      if (option.value !== undefined && option.value.trim().length > 0) {
        const value = option.value.trim();
        if (option.name === '--url') url = value;
        else { name = value; hasName = true; }
        continue;
      }
      if (option.value === undefined && optionTokens[index + 1] !== undefined && optionTokens[index + 1]!.trim().length > 0 && !optionTokens[index + 1]!.startsWith('--')) {
        const value = optionTokens[++index]!.trim();
        if (option.name === '--url') url = value;
        else { name = value; hasName = true; }
        continue;
      }
    }
    io.write(TUI_HOST_PAIR_HELP);
    return 2;
  }
  if (literalTokens.length > 0 || subcommand === undefined) {
    io.write(TUI_HOST_PAIR_HELP);
    return 2;
  }
  if (subcommand === 'unpair') {
    if (hasName) { io.write(TUI_HOST_PAIR_HELP); return 2; }
    if (url !== undefined && !canonicalizePairingHost(url)) { io.write('Use an exact HTTP(S) origin without a path, user information, query or fragment.'); return 2; }
    const configManager = new TuiConfigManager({ workingDir: roots.defaultWorkingDirectory, homeDir: roots.homeDirectory, surfaceRoot: GOODVIBES_TUI_SURFACE_ROOT, readOnly: true });
    if (url !== undefined) applyRuntimeConfigValue(configManager, 'daemon.connectedHost.url', canonicalizePairingHost(url)!);
    const result = await unpairTuiHost({ configManager, homeDirectory: roots.homeDirectory });
    io.write(formatTuiHostPairing(result));
    return result.status === 'cleared' ? 0 : 1;
  }
  if (url !== undefined && !canonicalizePairingHost(url)) { io.write('Use an exact HTTP(S) origin without a path, user information, query or fragment.'); return 2; }
  // The code is the device's key: it is read from the terminal, never an argument other processes can read.
  if (!io.interactive) { io.write('Pairing with a sign-in code is typed in a terminal: run goodvibes host pair there. Nothing was changed.'); return 2; }
  process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
  try {
    const configManager = new TuiConfigManager({ workingDir: roots.defaultWorkingDirectory, homeDir: roots.homeDirectory, surfaceRoot: GOODVIBES_TUI_SURFACE_ROOT, readOnly: true });
    if (url !== undefined) applyRuntimeConfigValue(configManager, 'daemon.connectedHost.url', canonicalizePairingHost(url)!);
    const code = await io.question('In your signed-in web UI: Devices and network, Pair something, then "Show the sign-in code once". Type or paste that code here (Enter alone cancels): ', controller.signal);
    if (controller.signal.aborted) {
      io.write('Pairing interrupted. Run goodvibes host pair again to see where it got to.');
      return 130;
    }
    if (!code.trim()) { io.write('Pairing cancelled. Nothing was changed.'); return 2; }
    const result = await pairTuiHostWithCode({ configManager, homeDirectory: roots.homeDirectory }, code, name, controller.signal);
    io.write(formatTuiHostPairing(result));
    return controller.signal.aborted ? 130 : result.status === 'paired' ? 0 : result.status === 'cancelled' ? 2 : 1;
  } catch (error) {
    if (controller.signal.aborted) {
      io.write('Pairing interrupted. Run goodvibes host pair again to see where it got to.');
      return 130;
    }
    io.write(`Pairing failed: ${summarizeError(error)}`);
    return 1;
  } finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
  }
}
