import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { DaemonOptions } from '@goodvibes/daemon';
import type { ContainedProcessHandle } from '@goodvibes/sandbox';
import type { ParsedCliArgs } from '../cli-args.ts';
import {
  invokeOneShotDaemonRpc,
  readLiveDiscovery,
  withDaemonRpcSession,
} from '../cli-daemon-bootstrap.ts';
import {
  handleMcpRepinCommand,
  handleMcpServeCommand,
  handleMcpSubcommand,
} from '../cli-mcp-commands.ts';
import { handlePluginSubcommand } from '../plugin-command.ts';
import { sanitizeDisplayText, stripAllAnsi } from '../tui/ansi-sanitize.ts';
import type { runInteractivePicker } from '../tui/palette.ts';
import type { TypedAhead } from '../tui/typed-ahead.ts';

export interface CliRunOptions {
  readonly argv: readonly string[];
  readonly cwd?: string | undefined;
  readonly openAgentPaneByDefault?: boolean | undefined;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly stdin?: NodeJS.ReadableStream | undefined;
  readonly stdinText?: string | undefined;
  readonly isTty?: boolean | undefined;
  /** Has the keyboard since the program began. */
  readonly typedAhead?: TypedAhead | undefined;
  readonly pickerImpl?: typeof runInteractivePicker | undefined;
  readonly standaloneDaemonOptions?: DaemonOptions | undefined;
  readonly sshSpawnImpl?: ((argv: readonly string[]) => ContainedProcessHandle) | undefined;
}

/**
 * Attempt to dispatch an unknown `/<name>` slash command to a plugin command registered
 * on the connected daemon via `plugins.list` + `plugins.invokeCommand`.
 * Returns `true` if a matching plugin command was found (and invoked), `false` otherwise.
 */
export async function tryInvokePluginSlashCommand(input: {
  readonly client: Pick<GoodVibesClient, 'call'>;
  readonly cmdName: string;
  readonly args: string;
  readonly sessionId?: string | undefined;
  readonly cwd: string;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<boolean> {
  const normalizedTarget = input.cmdName.trim().replace(/^\/+/, '').toLowerCase();
  if (!normalizedTarget) return false;
  let registered: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }> = [];
  try {
    const listRes = await input.client.call<{
      readonly commands?: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }>;
    }>('plugins.list', {});
    if (Array.isArray(listRes?.commands)) {
      registered = listRes.commands;
    }
  } catch {
    return false;
  }
  const match = registered.find((c) => c.name.trim().replace(/^\/+/, '').toLowerCase() === normalizedTarget);
  if (!match) return false;
  try {
    const res = await input.client.call<{
      readonly output?: readonly string[];
      readonly result?: unknown;
    }>('plugins.invokeCommand', {
      name: match.name,
      ...(input.args ? { args: input.args } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      workspaceRoot: input.cwd,
    });
    const lines = Array.isArray(res?.output)
      ? res.output.map((line) => sanitizeDisplayText(String(line)))
      : [];
    if (lines.length > 0) {
      input.out(`${lines.join('\n')}\n`);
    } else if (res?.result !== undefined) {
      const formatted = typeof res.result === 'string'
        ? sanitizeDisplayText(res.result)
        : sanitizeDisplayText(JSON.stringify(res.result, null, 2));
      input.out(`${formatted}\n`);
    }
  } catch (err) {
    input.errOut(`Plugin command "/${sanitizeDisplayText(match.name)}" failed: ${sanitizeDisplayText(err instanceof Error ? err.message : String(err))}\n`);
  }
  return true;
}

/**
 * Handle pre-daemon `plugin`, `mcp serve`, and offline `mcp repin` commands.
 * Returns an exit code when handled, or `null` to continue normal CLI dispatch.
 */
export async function handlePreDaemonMcpAndPluginCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly cwd: string;
  readonly dataDir: string;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number | null> {
  const { parsed, options, cwd, dataDir, out, errOut } = input;

  if (parsed.command === 'plugin') {
    return handlePluginSubcommand({
      subArgs: parsed.subArgs,
      cwd,
      dataDir,
      output: parsed.output,
      yes: parsed.yes,
      out,
      errOut,
      ...(options.standaloneDaemonOptions?.managedPolicy !== undefined
        ? { managedPolicy: options.standaloneDaemonOptions.managedPolicy }
        : {}),
      ...(options.standaloneDaemonOptions?.managedPolicyPath !== undefined
        ? { managedPolicyPath: options.standaloneDaemonOptions.managedPolicyPath }
        : {}),
      callDaemonRpc: <T>(method: string, params: Record<string, unknown>) =>
        invokeOneShotDaemonRpc<T>({
          method,
          params,
          standalone: parsed.standalone,
          dataDir,
          standaloneDaemonOptions: options.standaloneDaemonOptions,
        }),
      withDaemonRpc: <T>(fn: (callRpc: <R>(method: string, params: Record<string, unknown>) => Promise<R>) => Promise<T>) =>
        withDaemonRpcSession<T>(
          {
            standalone: parsed.standalone,
            dataDir,
            standaloneDaemonOptions: options.standaloneDaemonOptions,
          },
          fn,
        ),
      callRunningService: async <T>(method: string, params: Record<string, unknown>) =>
        (await readLiveDiscovery(dataDir))
          ? { result: await invokeOneShotDaemonRpc<T>({ method, params, standalone: false, dataDir, requireLiveDaemon: true }) }
          : undefined,
    });
  }

  if (parsed.command === 'mcp' && parsed.subArgs[0] === 'serve') {
    return handleMcpServeCommand({
      parsed,
      cwd,
      dataDir,
      stdin: options.stdin,
      stdinText: options.stdinText,
      out,
    });
  }

  // Offline `goodvibes mcp repin <serverName>` updates mcp-tool-pins.json directly without starting an embedded daemon
  if (
    parsed.command === 'mcp'
    && parsed.subArgs[0] === 'repin'
    && !parsed.standalone
    && !options.standaloneDaemonOptions
  ) {
    const live = await readLiveDiscovery(dataDir);
    if (!live) {
      try {
        return await handleMcpRepinCommand({
          serverName: parsed.subArgs[1],
          dataDir,
          output: parsed.output,
          client: null,
          out,
          errOut,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (parsed.output === 'json' || parsed.output === 'stream-json') {
          out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
        } else {
          errOut(`Error: ${stripAllAnsi(msg)}\n`);
        }
        return 1;
      }
    }
  }

  return null;
}

/**
 * Handle daemon-connected `goodvibes mcp <subcommand>` commands.
 */
export async function handleConnectedMcpCommand(input: {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly cwd: string;
  readonly dataDir: string;
  readonly client: GoodVibesClient;
  readonly wsUrl: string;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number> {
  const { parsed, options, cwd, dataDir, client, wsUrl, out, errOut } = input;
  return handleMcpSubcommand({
    parsed,
    cwd,
    dataDir,
    client,
    wsUrl,
    yes: parsed.yes,
    isTty: options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    stdin: options.stdin,
    stdinText: options.stdinText,
    out,
    errOut,
  });
}
