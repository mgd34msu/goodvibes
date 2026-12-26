/** The command of a plugin's hook only runs cut off from the network. Where nothing can do that, it does not run at all. */
import { detectContainmentCapabilities, hasNetworkIsolationBackend } from '@goodvibes/sandbox';

/** For the lists of plugins and of hooks. Found out by trying, once. */
export function whyHookCommandsDoNotRun(): string | undefined {
  if (hasNetworkIsolationBackend()) return undefined;
  const { preferredBackend, problem } = detectContainmentCapabilities();
  const why = preferredBackend === 'none'
    ? 'there is no sandbox on this computer.'
    : `they may only run without network access, and ${preferredBackend === 'landlock' ? 'Landlock' : 'bubblewrap'} can't cut that off here.`;
  return `Its hooks that run a command do not run: ${why}${problem === undefined ? '' : ` ${problem}`}`;
}
