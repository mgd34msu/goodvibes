/**
 * GoodVibes' own Git starts no program that signs in: which one that is, the settings of the repository can say too. When a server
 * asks for a sign-in, Git asks here for it, and outside of the sandbox the person's own Git looks for it, which knows nothing of the
 * repository. It only does that for the servers that were named beforehand.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { becomePerson, signInFromFile, type AsPerson } from './git-as-person.ts';
import { askForSignIn } from './git-relay.ts';
import type { PrivateFolder } from './private-folder.ts';
import { quote } from './shell.ts';

export interface SignInSource extends AsPerson {
  /** The servers that Git may sign in to, as `https://<name>`, with the port when there is one. */
  readonly servers: readonly string[];
}

/**
 * `get`, `store` or `erase` is the first argument, and what it is about comes line by line, see `git help credential`. While the
 * person's Git is asked, there is a file `asks`.
 */
const signInScript = (servers: readonly string[], fromFile: ReadonlySet<string>, person: string): string => `umask 077
dir=\${0%/*}
known=
asked=$(cat)
server=$(printf '%s\\n' "$asked" | {
  protocol= host=
  while IFS= read -r line; do
    case $line in
      protocol=*) protocol=\${line#*=} ;;
      host=*) host=\${line#*=} ;;
      url=*) exit ;;
    esac
  done
  printf '%s\\n' "$protocol://$host"
})
case $server in
${servers.map((server, i) => `  ${quote(server)})${fromFile.has(server) ? ` known=$dir/known-${i}` : ''} ;;`).join('\n')}
  *) exit 0 ;;
esac
${person}
export GIT_CONFIG_GLOBAL="$dir/settings" GIT_CONFIG_NOSYSTEM=1
cd /
: > "$dir/asks"
case $1 in
  get)
    # Of a remote that names somebody, only their password counts.
    if [ -n "$known" ] && user=$(printf '%s\\n' "$asked" | grep '^username=.'); then
      grep -qxF -e "$user" "$known" || known=
    fi
    if [ -n "$known" ]; then
      echo "from the file" > "$dir/given"
      cat "$known"
    elif given=$(printf '%s\\n' "$asked" | git credential fill 2> "$dir/said"); then
      : > "$dir/given"
      printf '%s\\n' "$given"
    else
      { printf '%s\\n' "$server"; cat "$dir/said"; } > "$dir/none"
    fi
    ;;
  # Without one, Git tries it with an empty name. That says nothing about what the person has.
  store | erase)
    if [ -e "$dir/given" ]; then
      from=$(cat "$dir/given")
      rm -f "$dir/given"
      [ "$1" = store ] || printf '%s\\n' "$server" > "$dir/refused"
      # The programs that keep passwords know nothing about one from the file.
      if [ -z "$from" ]; then
        what=approve
        [ "$1" = store ] || what=reject
        printf '%s\\n' "$asked" | git credential "$what"
      fi
    fi
    ;;
esac
rm -f "$dir/asks"
`;

export interface GitSignIn {
  /** For Git, before its command and behind all that turns off other programs for that. */
  readonly flags: readonly string[];
  /** What is started outside. */
  readonly script: string;
  /** Which server has refused the sign-in, or for which one there is none, with what the person's Git said then. Undefined when neither has happened. */
  readonly failure: () => { readonly server: string; readonly isRefused: boolean; readonly said?: string | undefined } | undefined;
}

/** `before` is the environment that Git gets. With `isApart` Git asks for the script to be started, and otherwise it starts it. */
export function prepareSignIn(place: PrivateFolder, source: SignInSource, before: Readonly<Record<string, string>>, isApart: boolean): GitSignIn {
  const folder = join(place.path, 'sign-in');
  const script = join(folder, 'script');
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, 'settings'), Buffer.from(source.settings, 'latin1'), { flag: 'wx', mode: 0o600 });
  const fromFile = new Set<string>();
  source.servers.forEach((server, i) => {
    const known = URL.canParse(server) ? signInFromFile(new URL(server).hostname) : undefined;
    if (!known || /[\r\n\0]/.test(known.user + known.password)) return;
    writeFileSync(join(folder, `known-${i}`), `username=${known.user}\npassword=${known.password}\n`, { flag: 'wx', mode: 0o600 });
    fromFile.add(server);
  });
  writeFileSync(script, signInScript(source.servers, fromFile, becomePerson(source, before, folder)), { flag: 'wx', mode: 0o600 });
  const read = (name: string): string | undefined => (existsSync(join(folder, name)) ? readFileSync(join(folder, name), 'utf8') : undefined);
  return {
    // Whether the path counts is up to the person's Git.
    flags: ['-c', 'credential.useHttpPath=true', '-c', `credential.helper=!${isApart ? askForSignIn : `/bin/sh ${quote(script)}`}`],
    script,
    failure: () => {
      const refused = read('refused');
      if (refused !== undefined) return { server: refused.trimEnd(), isRefused: true };
      const [server, ...said] = read('none')?.split('\n') ?? [];
      return server === undefined ? undefined : { server, isRefused: false, said: said.join('\n') };
    },
  };
}
