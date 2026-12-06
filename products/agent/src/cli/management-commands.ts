import { createCliSecretsCommand } from '@goodvibes/engine/terminal-shell/cli-secrets-command';
import { createCliWorkspaceCommands } from '@goodvibes/engine/terminal-shell/cli-workspace-commands';
import { createCliSubscriptionView } from '@goodvibes/engine/terminal-shell/cli-subscription-view';
import { cliCommandRefusal } from '@goodvibes/engine/terminal-shell/cli-output';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { withProviderServices, withSessionServices, type OneShotProviderServices, type OneShotSessionServices } from './one-shot-services.ts';
import { createRuntimeSecretsManager, resolveGoodVibesDaemonHome } from '@goodvibes/engine/platform/platform/config';
import { GOODVIBES_AGENT_SURFACE_ROOT } from '../config/surface.ts';
import { credentialWriteScopeWasRelocated, resolveCredentialDeleteScope, resolveCredentialWriteScope } from '../config/credential-scope.ts';

import { mintAgentDevicePairing } from '../agent/device-pairing.ts';
import type { CliCommandRuntime } from './management.ts';
import { formatAgentRecordSource } from '@goodvibes/engine/terminal-shell/agent-turn/record-labels';
import { appendTemporalLabel } from './temporal-label.ts';
import { createAgentDaemonVerbCaller } from '../runtime/client/daemon-verbs.ts';

/** The ordinary ask of a terminal command, opening on No (`[y/N]`). */
export async function askYesNoOnTerminal(question: string): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()); } finally { rl.close(); }
}

function parsePairingNameArg(
  cli: CliCommandRuntime['cli'],
): { readonly ok: true; readonly name: string | undefined } | { readonly ok: false } {
  if ((cli.literalArgs?.length ?? 0) > 0) return { ok: false };
  const optionArgs = optionArgsOf(cli);
  let name: string | undefined;
  for (let index = 0; index < optionArgs.length; index += 1) {
    const token = optionArgs[index]!;
    if (token === '--name') {
      if (name !== undefined) return { ok: false };
      const next = optionArgs[index + 1];
      if (next === undefined || next.startsWith('--') || next.trim().length === 0) return { ok: false };
      name = next;
      index += 1;
      continue;
    }
    if (token.startsWith('--name=')) {
      if (name !== undefined) return { ok: false };
      const value = token.slice('--name='.length);
      if (value.trim().length === 0) return { ok: false };
      name = value;
      continue;
    }
    return { ok: false };
  }
  return { ok: true, name };
}

/**
 * `goodvibes-agent pair`: mint a named device token on the connected host and
 * print its `#pair=` link and QR. The Agent's own host credential is never printed.
 */
export async function renderPairing(runtime: CliCommandRuntime): Promise<{ readonly output: string; readonly exitCode: number }> {
  const parsedName = parsePairingNameArg(runtime.cli);
  if (!parsedName.ok) {
    return cliCommandRefusal(runtime.cli, 'usage', `Usage: ${runtime.cli.binary} pair [--name <device name>]`);
  }
  const name = parsedName.name;
  const json = runtime.cli.flags.outputFormat === 'json';
  const outcome = await mintAgentDevicePairing(
    createAgentDaemonVerbCaller({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory, invokeTimeoutMs: 15_000 }),
    { ...(name === undefined ? {} : { name }), qr: !json, ...(!json && process.stdin.isTTY ? { askToServe: askYesNoOnTerminal } : {}) },
  );
  if (!outcome.ok) {
    return {
      output: json ? JSON.stringify({ ok: false, kind: 'pairing_failed', error: outcome.error, next: outcome.next }, null, 2) : outcome.text ?? `${outcome.error}\n  next ${outcome.next}`,
      exitCode: 1,
    };
  }
  return {
    output: json ? JSON.stringify({ ok: true, link: outcome.link, tokenName: outcome.tokenName, tokenId: outcome.tokenId, forThisMachine: outcome.forThisMachine }, null, 2) : outcome.text,
    exitCode: 0,
  };
}

/** The refusal `tasks submit` prints: the Agent's task workflow belongs to the connected host. */
export function taskSubmitRefusal(): { readonly ok: false; readonly kind: 'task_submit_refused'; readonly error: string; readonly next: readonly string[]; readonly text: string } {
  const error = 'GoodVibes Agent blocks CLI task submission from the host-owned task workflow.';
  const next = [
    'do normal assistant work in the main Agent conversation or use `goodvibes-agent run <prompt>` for an explicit one-shot run.',
    'for build/fix/review use `goodvibes-agent delegate <task>` for explicit GoodVibes TUI handoff.',
  ];
  return {
    ok: false, kind: 'task_submit_refused', error, next,
    text: [error, `  policy ${next[0]}`, `  build/fix/review ${next[1]!.replace(/^for build\/fix\/review /, '')}`, '  result no local task was started.'].join('\n'),
  };
}

export const { renderSubscriptions } = createCliSubscriptionView<CliCommandRuntime, OneShotProviderServices>(
  (runtime, fn) => withProviderServices(runtime, fn, { modelData: 'skip' }), {
  inline: false,
  manualOnly: true,
  binary: (runtime) => runtime.cli.binary,
  source: formatAgentRecordSource,
  time: (timestamp) => appendTemporalLabel(new Date(timestamp).toISOString(), timestamp),
});

export const { runSecrets } = createCliSecretsCommand<CliCommandRuntime>({
  createSecrets: (runtime) => createRuntimeSecretsManager({
    projectRoot: runtime.workingDirectory, globalHome: runtime.homeDirectory, surfaceRoot: GOODVIBES_AGENT_SURFACE_ROOT,
    configManager: runtime.configManager, daemonHome: resolveGoodVibesDaemonHome(runtime.homeDirectory),
  }),
  binary: (runtime) => runtime.cli.binary,
  inline: false,
  writeScope: resolveCredentialWriteScope,
  deleteScope: resolveCredentialDeleteScope,
  relocation: (key, requested) =>
    credentialWriteScopeWasRelocated(key, requested)
      ? [
          '  note filed in the daemon tier instead of ' +
            requested +
            ', the daemon is what reads this credential, and it reads only its own tier',
        ]
      : [],
});
export const { handleSessions, handleTasks } = createCliWorkspaceCommands<CliCommandRuntime, OneShotSessionServices>(withSessionServices, {
  binary: (runtime) => runtime.cli.binary,
  inline: false,
  time: (timestamp) => appendTemporalLabel(new Date(timestamp).toISOString(), timestamp),
  allowSubmit: false,
  verbs: (runtime) => createAgentDaemonVerbCaller({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory, invokeTimeoutMs: 15_000 }),
  async submit(runtime, _rest) {
    const refusal = taskSubmitRefusal();
    return { output: runtime.cli.flags.outputFormat === 'json' ? JSON.stringify(refusal, null, 2) : refusal.text, exitCode: 2 };
  },
});
