import { inspectShellSendRecipients, walkShellCommand } from '@goodvibes/policy';
import type { GitServersFor } from '@goodvibes/sandbox';

/** The addresses behind `git clone`, as they stand in the command. One that is only put together while it runs isn't among them. */
function clonesIn(command: string, cwd: string): readonly string[] {
  if (!/\bclone\b/.test(command)) return [];
  return walkShellCommand(command, { cwd, readScripts: false }).programs.flatMap(({ program, args, words }) => {
    const at = program === 'git' ? args.indexOf('clone') : -1;
    return at < 0 ? [] : args.filter((arg, i) => i > at && !arg.startsWith('-') && words[i + 1]?.built !== true);
  });
}

/** What a command may reach with the sign-in of the person. Whether it pushes is read as for its permission, and before it can change anything about that. */
export const gitServersFor = (command: string, cwd: string, folders: readonly string[]): GitServersFor => ({
  folders,
  clones: clonesIn(command, cwd),
  namesGit: /\bgit\b/.test(command),
  mayPush: () => inspectShellSendRecipients(command, cwd).recipients.some(({ program, kind }) => program === 'git' && kind === 'remote'),
});
