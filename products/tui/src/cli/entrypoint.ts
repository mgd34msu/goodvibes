import { GOODVIBES_TUI_SURFACE_ROOT } from '../config/surface.ts';
import { startupNoticeWriter } from '@goodvibes/engine/terminal-shell/cli-entrypoint';
import {
  parseNativeShellCli,
  shellMetadataResult,
  writeCliUsageRefusal,
  applyCliModelSelection,
  resolveShellRoots,
  type ShellEntrypointRoots,
} from '@goodvibes/engine/terminal-shell/cli-entrypoint';
export type { ShellEntrypointRoots } from '@goodvibes/engine/terminal-shell/cli-entrypoint';
// Only what every command shares loads here: parsing, the configuration and
// its overrides. Each command's own module graph loads when it is chosen, so
// `status` never loads the headless turn and neither loads the terminal UI.
import { headlessRunFlagErrors } from '@goodvibes/engine/terminal-shell/headless-turn-events';
import { join, resolve } from 'node:path';
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { TuiConfigManager } from '../config/host-settings.ts';
import { formatProviderModel, getModelIdFromProviderModel, getProviderIdFromModel } from '@goodvibes/engine/platform/platform/providers/provider-model';
import { GlobalNetworkTransportInstaller } from '@goodvibes/engine/platform/platform/runtime/transport';
import { configureActivityLogger } from '@goodvibes/engine/platform/platform/utils';
import { projectFolderOf } from '@goodvibes/engine/platform/platform/runtime/shell-paths';
import {
  applyRuntimeCommandEndpointFlagOverrides,
  applyRuntimeConfigOverrides,
  applyRuntimeConfigValue,
  applyRuntimeFeatureFlagOverrides,
} from '@goodvibes/engine/terminal-shell/cli-config-overrides';
import { parseGoodVibesCli } from '@goodvibes/engine/terminal-shell/cli-parser';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { renderCompletion } from './completion.ts';
import { renderGoodVibesCommandHelp, renderGoodVibesHelp, renderGoodVibesUsageLine, renderGoodVibesVersion } from './help.ts';
import { ensureGoodvibesGitignore } from './ensure-goodvibes-gitignore.ts';
import { parseDeepLink } from '../input/commands/deep-link.ts';
import { registerSelfAcpCommand } from '../self-acp-command.ts';
import { deferIngestionNoticesToApp } from '@goodvibes/engine/platform/platform/config';

export type PreparedShellCliRuntime = {
  readonly cli: ReturnType<typeof parseGoodVibesCli>;
  readonly configManager: ConfigManager;
  readonly bootstrapWorkingDir: string;
  readonly bootstrapHomeDirectory: string;
};

const DOCTOR_SUBCOMMANDS = ['explain', 'routing', 'hooks'] as const;

export type DoctorCliRoute =
  | { readonly kind: 'status' }
  | { readonly kind: 'usage'; readonly usage: string }
  | {
      readonly kind: 'subcommand';
      readonly subcommand: (typeof DOCTOR_SUBCOMMANDS)[number];
      readonly args: readonly string[];
    };

export function resolveDoctorCliRoute(cli: {
  readonly commandArgs: readonly string[];
  readonly literalArgs?: readonly string[] | undefined;
}): DoctorCliRoute {
  const doctorOptionArgs = optionArgsOf(cli);
  const doctorLiteralArgs = cli.literalArgs ?? [];
  const usage = 'Usage: goodvibes doctor [explain|routing|hooks] [--strict]';
  if (doctorOptionArgs.length === 0) {
    return doctorLiteralArgs.length > 0 ? { kind: 'usage', usage } : { kind: 'status' };
  }
  const subcommand = doctorOptionArgs[0]!;
  if (!(DOCTOR_SUBCOMMANDS as readonly string[]).includes(subcommand)) {
    return { kind: 'usage', usage };
  }
  if ((subcommand === 'routing' || subcommand === 'hooks') && (doctorOptionArgs.length > 1 || doctorLiteralArgs.length > 0)) {
    return { kind: 'usage', usage: `Usage: goodvibes doctor ${subcommand}` };
  }
  return {
    kind: 'subcommand',
    subcommand: subcommand as (typeof DOCTOR_SUBCOMMANDS)[number],
    args: [...doctorOptionArgs.slice(1), ...doctorLiteralArgs],
  };
}

export type SetupCliRoute =
  | { readonly kind: 'interactive' }
  | { readonly kind: 'status' }
  | { readonly kind: 'usage'; readonly usage: string };

export function resolveSetupCliRoute(
  cli: {
    readonly commandArgs: readonly string[];
    readonly literalArgs?: readonly string[] | undefined;
  },
  binary = 'goodvibes',
): SetupCliRoute {
  const setupOptionArgs = optionArgsOf(cli);
  const setupLiteralArgs = cli.literalArgs ?? [];
  if (setupOptionArgs.length === 0 && setupLiteralArgs.length === 0) {
    return { kind: 'interactive' };
  }
  if (setupOptionArgs.length === 1 && setupOptionArgs[0] === 'status' && setupLiteralArgs.length === 0) {
    return { kind: 'status' };
  }
  return { kind: 'usage', usage: `Usage: ${binary} setup [status]` };
}

export type StatusCliRoute =
  | { readonly kind: 'status' }
  | { readonly kind: 'usage'; readonly usage: string };

export function resolveStatusCliRoute(
  cli: {
    readonly commandArgs: readonly string[];
    readonly literalArgs?: readonly string[] | undefined;
  },
  binary = 'goodvibes',
): StatusCliRoute {
  const statusOptionArgs = optionArgsOf(cli);
  const statusLiteralArgs = cli.literalArgs ?? [];
  if (statusOptionArgs.length === 0 && statusLiteralArgs.length === 0) {
    return { kind: 'status' };
  }
  return { kind: 'usage', usage: `Usage: ${binary} status` };
}

const resolveShellEntrypointOwnership = resolveShellRoots;

export async function prepareShellCliRuntime(
  argv: readonly string[],
  roots: ShellEntrypointRoots,
  binary = 'goodvibes',
): Promise<PreparedShellCliRuntime> {
  // Product-owned host pairing is isolated from shared CLI/model dispatch.
  if (argv[0] === 'host') {
    const { runTuiHostCommand } = await import('./host-pair-command.ts');
    process.exit(await runTuiHostCommand(argv.slice(1), roots));
  }
  const { native, cli } = parseNativeShellCli(argv, binary, parseGoodVibesCli);
  const errors = [...cli.errors, ...headlessRunFlagErrors(native.run ?? {}, cli.command, cli.flags.outputFormat)];

  // A usage error is the error and, for a wrong command line, the command's one usage line; JSON when asked for.
  const refuseUsage = async (lines: readonly string[], usageLine?: string): Promise<never> => {
    await writeCliUsageRefusal(cli, lines, usageLine, {
      stdout: (text) => console.log(text),
      stderr: (text) => console.error(text),
      loadRunResultWriter: async () => (await import('./native-headless.ts')).writeNativeHeadlessResult,
    });
    process.exit(2);
  };
  if (errors.length > 0) {
    await refuseUsage(errors, renderGoodVibesUsageLine(cli, binary));
  }

  if (cli.warnings.length > 0) {
    for (const warning of cli.warnings) {
      console.warn(`[goodvibes] warning: ${warning}`);
    }
  }

  const metadata = shellMetadataResult(cli, binary, {
    help: renderGoodVibesHelp,
    commandHelp: renderGoodVibesCommandHelp,
    version: renderGoodVibesVersion,
    completion: renderCompletion,
  });
  if (metadata) {
    if (metadata.stdout !== undefined) console.log(metadata.stdout);
    if (metadata.stderr !== undefined) console.error(metadata.stderr);
    process.exit(metadata.exitCode);
  }

  if (cli.command === 'serve') {
    // The daemon is its own product and its own binary. This app is a client:
    // it never hosts one, so `serve` names something it cannot do. Say which
    // command to run instead rather than starting a daemon that would be a
    // second, drifting copy of the real one.
    await refuseUsage([
      '`goodvibes serve` is gone: the daemon is a separate program now. Run `goodvibes-daemon serve` (installed alongside this app), or `goodvibes service start` to start the installed service.',
    ]);
  }

  const setupRoute = cli.command === 'setup' ? resolveSetupCliRoute(cli, binary) : undefined;
  if (setupRoute?.kind === 'usage') {
    await refuseUsage([setupRoute.usage]);
  }
  if (cli.command === 'status') {
    const statusRoute = resolveStatusCliRoute(cli, binary);
    if (statusRoute.kind === 'usage') {
      await refuseUsage([statusRoute.usage]);
    }
  }

  const { workingDirectory: bootstrapWorkingDir, homeDirectory: bootstrapHomeDirectory } = resolveShellEntrypointOwnership(
    roots,
    cli.flags.workingDir ?? (cli.command === 'tui' ? cli.commandArgs[0] : undefined),
  );
  // One daemon home for the whole process: the flag wins over GOODVIBES_DAEMON_HOME,
  // and every reader resolves it through resolveGoodVibesDaemonHome.
  if (cli.flags.daemonHome) process.env['GOODVIBES_DAEMON_HOME'] = resolve(cli.flags.daemonHome);
  // The activity log is the project's, whatever folder of it the program was opened in.
  configureActivityLogger(join(projectFolderOf(bootstrapWorkingDir), '.goodvibes', 'logs'));
  // Only prints the first time the rule is actually appended (not on every
  // launch), see ensureGoodvibesGitignore's return-value doc.
  // `status`, `doctor`, and `ps` never edit the project's files.
  const isDiagnostic = cli.command === 'status' || cli.command === 'doctor' || setupRoute?.kind === 'status';
  const skipGitignore = cli.command === 'run' || cli.command === 'ps' || isDiagnostic;
  if (!skipGitignore && ensureGoodvibesGitignore(projectFolderOf(bootstrapWorkingDir))) {
    startupNoticeWriter(cli, { out: console.log, err: console.error })(
      "[goodvibes] git now ignores '.goodvibes/' in this clone (.git/info/exclude; your .gitignore is unchanged): it holds transient TUI state (logs, session cache, exec output), not project source.",
    );
  }
  // The full-screen app shows skipped settings itself; stderr would repeat them under it.
  if (cli.command === 'tui') deferIngestionNoticesToApp();
  const configManager = new TuiConfigManager({
    workingDir: bootstrapWorkingDir,
    homeDir: bootstrapHomeDirectory,
    surfaceRoot: GOODVIBES_TUI_SURFACE_ROOT,
  });
  new GlobalNetworkTransportInstaller().install(configManager);

  // Override errors end the run before runtime construction, headless effects or command dispatch.
  const overrideErrors = applyRuntimeConfigOverrides(configManager, cli.flags.configOverrides);
  if (overrideErrors.length > 0) await refuseUsage(overrideErrors);
  const featureOverrideErrors = applyRuntimeFeatureFlagOverrides(configManager, {
    enableFeatures: cli.flags.enableFeatures,
    disableFeatures: cli.flags.disableFeatures,
  });
  if (featureOverrideErrors.length > 0) await refuseUsage(featureOverrideErrors);

  applyCliModelSelection(cli.flags, {
    current: () => configManager.get('provider.model'),
    provider: getProviderIdFromModel,
    model: getModelIdFromProviderModel,
    format: formatProviderModel,
    apply: (model) => {
      applyRuntimeConfigValue(configManager, 'provider.model', model);
    },
  });
  const endpointOverrideErrors = applyRuntimeCommandEndpointFlagOverrides(configManager, cli.command, cli.flags);
  if (endpointOverrideErrors.length > 0) await refuseUsage(endpointOverrideErrors);

  if (cli.command === 'open' && (cli.commandArgs.length !== 1 || !parseDeepLink(cli.commandArgs[0]!))) {
    await refuseUsage([
      `goodvibes open takes one link: goodvibes://open/<view>[?target=<id>[:<kind>]]${cli.commandArgs[0] ? ` ("${cli.commandArgs[0]}" is not one)` : ''}.`,
    ]);
  }

  if (cli.command === 'doctor') {
    const route = resolveDoctorCliRoute(cli);
    if (route.kind === 'usage') {
      await refuseUsage([route.usage]);
    }
    if (route.kind === 'subcommand') {
      const { handleDoctorSubcommand } = await import('./doctor.ts');
      const result = await handleDoctorSubcommand({
        subcommand: route.subcommand,
        args: route.args,
        configManager,
        workingDirectory: bootstrapWorkingDir,
        homeDirectory: bootstrapHomeDirectory,
        outputFormat: cli.flags.outputFormat,
      });
      if (result) {
        console.log(result.output);
        process.exit(result.exitCode);
      }
    }
  }

  const commandRuntime = { cli, configManager, workingDirectory: bootstrapWorkingDir, homeDirectory: bootstrapHomeDirectory };
  if (isDiagnostic) {
    const { runStatusCommand } = await import('./status-command.ts');
    process.exit(await runStatusCommand(commandRuntime));
  }

  // `ps` only talks to the running daemon and never starts ACP agents.
  if (cli.command === 'ps') {
    const { handleGoodVibesCliCommand } = await import('./management.ts');
    const cliCommandResult = await handleGoodVibesCliCommand(commandRuntime);
    process.exit(cliCommandResult.exitCode);
  }

  // Everything from here on (a turn, management, the terminal UI) may start ACP agents.
  await registerSelfAcpCommand();
  if (cli.command === 'run') {
    const { runNativeHeadlessCommand } = await import('./native-headless-command.ts');
    process.exit(await runNativeHeadlessCommand(commandRuntime, native.mode, native.run));
  }

  const { handleGoodVibesCliCommand } = await import('./management.ts');
  const cliCommandResult = await handleGoodVibesCliCommand({
    cli,
    configManager,
    workingDirectory: bootstrapWorkingDir,
    homeDirectory: bootstrapHomeDirectory,
  });
  if (cliCommandResult.handled) {
    process.exit(cliCommandResult.exitCode);
  }

  return { cli, configManager, bootstrapWorkingDir, bootstrapHomeDirectory };
}
