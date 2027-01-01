/**
 * Single source of truth for OpenSSH short flags that take an argument value
 * (including `-P <tag>` added in OpenSSH 8.8, plus `-F`, `-J`, `-o`, `-E`, `-I`, etc.).
 */
export const SSH_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  'B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'P', 'p', 'Q', 'R', 'S', 'W', 'w',
]);

/** `autossh` accepts all OpenSSH value flags plus `-M <port[:echo_port]>`. */
export const AUTOSSH_VALUE_FLAG_CHARS: ReadonlySet<string> = new Set([
  ...SSH_VALUE_FLAG_CHARS,
  'M',
]);

export const MOSH_SAFE_BOOL_OPTS: ReadonlySet<string> = new Set([
  'a', 'n', '4', '6', 'no-init', 'no-ssh-pty', 'help', 'version', 'predict-overwrite',
]);

export const MOSH_SAFE_VALUE_OPTS: ReadonlySet<string> = new Set([
  'p', 'port', 'bind-server', 'family', 'predict', 'experimental-remote-ip',
]);

/** Parse clustered short flags for ssh/slogin/autossh/scp/sftp while returning any consumed option `(flagChar, value)` pair. */
export function consumeSshClusteredFlag(
  arg: string,
  nextArg: string | undefined,
  valueChars: ReadonlySet<string>,
): { readonly consumedNext: boolean; readonly flagChar?: string; readonly value?: string } {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) {
    return { consumedNext: false };
  }
  for (let k = 1; k < arg.length; k += 1) {
    const ch = arg[k]!;
    if (valueChars.has(ch)) {
      if (k === arg.length - 1) {
        return { consumedNext: true, flagChar: ch, ...(nextArg !== undefined ? { value: nextArg } : {}) };
      }
      return { consumedNext: false, flagChar: ch, value: arg.slice(k + 1) };
    }
  }
  return { consumedNext: false };
}
