import { existsSync } from 'node:fs';
import { cliCommandRefusal } from '@goodvibes/engine/terminal-shell/cli-output';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { readCliModelInUse, readCliProviderSignInFacts, readSavedCliModelInUse } from '@goodvibes/engine/terminal-shell/cli-status-facts';
import {
  formatAgentSetupPreflight,
  runAgentSetupPreflight,
} from '@goodvibes/engine/terminal-shell/agent-setup-preflight';
import { agentTrustsScannedServer } from '../runtime/lan-scan-consent-store.ts';
import { readConnectedHostReadiness, type ConnectedHostReadiness } from '../runtime/connected-host-readiness.ts';
import { canonicalizePairingHost, readAgentHostPairing } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-pairing-store';
import { resolveConnectedHostAddress } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-dial';
import { connectedHostOperatorTokenPath, readConnectedHostOperatorToken } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-auth';
import { fetchDaemonCredentialAvailability } from '../config/credential-status.ts';
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { readOnboardingDoneMarker } from '../runtime/onboarding/completion.ts';
import { createShellPathService } from '@goodvibes/engine/platform/platform/runtime/shell-paths';
import { buildCliStatusSnapshot, renderCliStatus, renderOnboardingCliStatus } from './status.ts';
import type { GoodVibesCliParseResult } from './types.ts';
import { resolveDoctorExitCode } from './doctor-exit.ts';
import { buildCliServicePosture } from './service-posture.ts';
import { inspectCliExternalRuntime } from './external-runtime.ts';
import { inspectConnectedHostMetrics } from './connected-host-metrics.ts';
import { DAEMON_STATE_SURFACE_ROOT } from '@goodvibes/engine/platform/platform/daemon/lifecycle-marker';
import { GOODVIBES_AGENT_SURFACE_ROOT } from '../config/surface.ts';
import { writeExitingStdoutLine, writeFatalLine } from '../utils/fatal-boot-write.ts';
import { readCheckpointRegistrationSetting } from '@goodvibes/engine/platform/platform/config/checkpoint-settings';
import { resolveCheckpointEligibilitySync } from '../config/workspace-registration.ts';

/** What `status`, `doctor` and `onboarding status` read: the prepared configuration and its roots. */
export interface StatusCommandRuntime {
  readonly cli: GoodVibesCliParseResult;
  readonly configManager: ConfigManager;
  readonly workingDirectory: string;
  readonly homeDirectory: string;
}

/** `setup preflight` / `onboarding preflight`: runs the unified setup preflight check once and prints the report. */
export async function runSetupPreflightCommand(runtime: StatusCommandRuntime): Promise<number> {
  const { cli, configManager, workingDirectory, homeDirectory } = runtime;
  const shellPaths = createShellPathService({ workingDirectory, homeDirectory });
  const report = await runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    surfaceRoot: GOODVIBES_AGENT_SURFACE_ROOT,
    trustScannedServer: (server) => agentTrustsScannedServer(server, shellPaths, GOODVIBES_AGENT_SURFACE_ROOT),
  });
  writeExitingStdoutLine(
    cli.flags.outputFormat === 'json'
      ? JSON.stringify(report, null, 2)
      : formatAgentSetupPreflight(report),
  );
  return 0;
}

/** `setup status` / `onboarding status`: runs the unified preflight first, then prints the consolidated report. */
export async function runOnboardingStatusCommand(runtime: StatusCommandRuntime): Promise<number> {
  const { cli, configManager, workingDirectory, homeDirectory } = runtime;
  const shellPaths = createShellPathService({ workingDirectory, homeDirectory });
  const selectedHost = canonicalizePairingHost(resolveConnectedHostAddress(configManager).baseUrl) ?? '(invalid endpoint)';
  const preflight = await runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    surfaceRoot: GOODVIBES_AGENT_SURFACE_ROOT,
    trustScannedServer: (server) => agentTrustsScannedServer(server, shellPaths, GOODVIBES_AGENT_SURFACE_ROOT),
  });
  // Only issue the separate control.auth.current probe when the unified preflight confirmed
  // a reachable host with a credential; otherwise derive the honest readiness directly without
  // paying a second connect-timeout wait against an unreachable or disabled host.
  const nativeReadiness: ConnectedHostReadiness = preflight.daemonHost.state === 'disabled'
    ? { status: 'disabled', detail: preflight.daemonHost.summary }
    : preflight.daemonHost.state === 'stopped-but-installed' || preflight.daemonHost.state === 'unreachable'
      ? {
          status: 'unavailable',
          detail: `${preflight.daemonHost.summary}${preflight.daemonHost.shortestFix ? ` Next: ${preflight.daemonHost.shortestFix}` : ''}`,
        }
      : !preflight.daemonHost.tokenPresent
        ? {
            status: 'missing-credential',
            detail: `No effective connected-host credential found (${preflight.daemonHost.tokenPath}). Pair with goodvibes-agent setup pair --with-code, then rerun setup status.`,
          }
        : await readConnectedHostReadiness({ configManager, homeDirectory });
  const pairingStatus = readAgentHostPairing(homeDirectory, selectedHost).status;
  writeExitingStdoutLine(
    renderOnboardingCliStatus({
      configManager,
      workingDirectory,
      homeDirectory,
      onboardingMarker: readOnboardingDoneMarker(shellPaths),
      nativeReadiness,
      pairingStatus,
      selectedHost,
      preflight,
      outputFormat: cli.flags.outputFormat,
    }),
  );
  return 0;
}

/** `status` and `doctor`: prints the report and returns the exit code. */
export async function runStatusCommand(runtime: StatusCommandRuntime): Promise<number> {
  const { cli, configManager, workingDirectory, homeDirectory } = runtime;
  const optionArgs = optionArgsOf(cli);
  const literalArgs = cli.literalArgs ?? [];
  if (cli.command === 'status' && (optionArgs.length > 0 || literalArgs.length > 0)) {
    const refusal = cliCommandRefusal(cli, 'usage', `Usage: ${cli.binary} status [--json]`);
    if (cli.flags.outputFormat === 'json') writeExitingStdoutLine(refusal.output);
    else writeFatalLine(refusal.output);
    return 2;
  }
  if (cli.command === 'doctor' && (!optionArgs.every((arg) => arg === '--strict') || literalArgs.length > 0)) {
    const refusal = cliCommandRefusal(cli, 'usage', `Usage: ${cli.binary} doctor [--strict] [--json]`);
    if (cli.flags.outputFormat === 'json') writeExitingStdoutLine(refusal.output);
    else writeFatalLine(refusal.output);
    return 2;
  }
  const shellPaths = createShellPathService({ workingDirectory, homeDirectory });
  const userStorePath = shellPaths.resolveUserPath(DAEMON_STATE_SURFACE_ROOT, 'auth-users.json');
  const bootstrapCredentialPath = shellPaths.resolveUserPath(DAEMON_STATE_SURFACE_ROOT, 'auth-bootstrap.txt');
  const operatorTokenPath = connectedHostOperatorTokenPath(homeDirectory);
  const onboardingMarker = readOnboardingDoneMarker(shellPaths);
  const service = await buildCliServicePosture({ configManager, workingDirectory, homeDirectory });
  const externalRuntime = await inspectCliExternalRuntime({ configManager, homeDirectory });
  // Only probe host metrics when the host is actually reachable, otherwise
  // the unreachability is already reported in the connected-host block above,
  // and skipping the call avoids a second connect-timeout wait. When reachable,
  // the probe classifies token/scope/route state honestly (including the
  // read:telemetry scope-missing case) rather than rendering zeros.
  const connectedHostMetrics = externalRuntime.reachable
    ? await inspectConnectedHostMetrics({ configManager, homeDirectory })
    : undefined;
  // One bounded, secret-free read of what the host's store holds, beside the metrics.
  const connectedHostCredentials = externalRuntime.reachable
    ? await fetchDaemonCredentialAvailability({
        baseUrl: externalRuntime.baseUrl,
        token: readConnectedHostOperatorToken(homeDirectory, externalRuntime.baseUrl).token,
      })
    : undefined;
  const effectiveOperatorTokenPath = externalRuntime.operatorToken.present ? externalRuntime.operatorToken.path : operatorTokenPath;
  const checkpoints = {
    // Honest to the checkpoint boundary: a workspace is "registered" for
    // checkpoints only when it is checkpoint-ELIGIBLE (an explicit owner
    // opt-in), not merely present in the shared store as a TUI self-record.
    workspaceRegistered: resolveCheckpointEligibilitySync(shellPaths, workingDirectory).status === 'covered',
    unregisteredWorkspaceMode: readCheckpointRegistrationSetting(configManager),
  };
  // The model a run would use, resolved as the registry a run builds resolves it (custom providers, the saved
  // scan): from the saved names when they settle it, else by building that registry, loaded only then.
  const modelInUse = readSavedCliModelInUse(configManager, { homeDirectory, surfaceRoot: GOODVIBES_AGENT_SURFACE_ROOT, trustScannedServer: (server) => agentTrustsScannedServer(server, shellPaths, GOODVIBES_AGENT_SURFACE_ROOT) })
    ?? await (await import('./one-shot-services.ts')).withProviderServices(runtime, ({ providerRegistry }) => readCliModelInUse(providerRegistry), { modelData: 'skip' });
  const statusOptions = {
    configManager,
    workingDirectory,
    homeDirectory,
    modelInUse,
    providerSignIn: readCliProviderSignInFacts(configManager, shellPaths, modelInUse.provider),
    onboardingMarker,
    checkpoints,
    auth: {
      userStorePath,
      userStorePresent: existsSync(userStorePath),
      bootstrapCredentialPath,
      bootstrapCredentialPresent: existsSync(bootstrapCredentialPath),
      operatorTokenPath: effectiveOperatorTokenPath,
      operatorTokenPresent: externalRuntime.operatorToken.present,
    },
    service,
    externalRuntime,
    connectedHostMetrics,
    ...(connectedHostCredentials ? { connectedHostCredentials } : {}),
    doctor: cli.command === 'doctor',
    outputFormat: cli.flags.outputFormat,
  };
  const snapshot = buildCliStatusSnapshot(statusOptions);
  writeExitingStdoutLine(renderCliStatus(statusOptions, snapshot));
  return cli.command === 'doctor' ? resolveDoctorExitCode(snapshot.findings, optionArgsOf(cli).includes('--strict')) : 0;
}
