import { nameStrength, splitNameWords, standsOutAsSecret, type NameStrength } from './credential-names.ts';

/** With which options programs are given a password, and with which ones they are not although they are named like it. */

export interface PasswordOptions {
  readonly programs: string;
  /** The password is the next word, or stands right behind the option. */
  readonly given?: readonly string[];
  /** The password only ever stands right behind the option; the next word is something else. */
  readonly attached?: readonly string[];
  /** Behind the option stands a name and then the password. */
  readonly login?: readonly string[];
  /** What stands between the two. */
  readonly between?: string;
  /** Only behind one of these words: `docker login -p`, but not `docker run -p`. */
  readonly after?: string;
}

export const PASSWORD_OPTIONS: readonly PasswordOptions[] = [
  { programs: 'mysql mysqldump mysqladmin mysqlimport mysqlshow mysqlcheck mysqlslap mysqlbinlog mysqlsh mysqlpump mariadb mariadb-dump mariadb-admin mariadb-import mariadb-check mycli', attached: ['-p'] },
  { programs: 'curl', login: ['-u', '-U', '--user', '--proxy-user'], between: ':' },
  // `-b cookies.txt` names a file
  { programs: 'curl', login: ['-b', '--cookie'], between: '=' },
  { programs: 'http https ab', login: ['-a', '-A', '--auth'], between: ':' },
  { programs: 'sshpass mongo mongosh mongodump mongorestore mongoimport mongoexport useradd usermod rdesktop', given: ['-p'] },
  { programs: 'docker podman nerdctl buildah skopeo crane helm oc az', given: ['-p'], after: 'login' },
  { programs: 'redis-cli', given: ['-a'] },
  { programs: 'ldapsearch ldapmodify ldapadd ldapdelete ldapwhoami ldappasswd ldapcompare ldapmodrdn', given: ['-w'] },
  { programs: 'zip unzip zipcloak sqlcmd bcp mosquitto_pub mosquitto_sub mosquitto_rr ipmitool', given: ['-P'] },
  { programs: '7z 7za 7zr 7zz', attached: ['-p'] },
  { programs: 'rar unrar', attached: ['-hp', '-p'] },
  { programs: 'ssh-keygen', given: ['-N', '-P'] },
  { programs: 'plink pscp psftp putty', given: ['-pw'] },
  { programs: 'keytool jarsigner', given: ['-storepass', '-keypass', '-srcstorepass', '-srckeypass', '-deststorepass', '-destkeypass', '-new'] },
  { programs: 'openssl', given: ['-k'] },
  { programs: 'openssl', login: ['-pass', '-passin', '-passout'], between: 'pass:' },
  { programs: 'smbclient rpcclient smbget', login: ['-U', '--user'], between: '%' },
  { programs: 'lftp', login: ['-u', '--user'], between: ',' },
  { programs: 'nmcli', given: ['password', 'wifi-sec.psk', '802-11-wireless-security.psk'] },
  { programs: 'gh', given: ['-b', '--body'], after: 'secret' },
  { programs: 'security', given: ['-w', '-p', '-P'], after: 'add-generic-password add-internet-password unlock-keychain create-keychain import export' },
  { programs: 'security', given: ['-k'], after: 'set-key-partition-list' },
  { programs: 'snmpget snmpgetnext snmpwalk snmpbulkget snmpbulkwalk snmpset snmptable snmptrap', given: ['-c', '-A', '-X'] },
  { programs: 'twine', given: ['-p'] },
  { programs: 'dotnet', given: ['-k'], after: 'nuget' },
  { programs: 'doctl flyctl vercel', given: ['-t'] },
  { programs: 'tailscale', given: ['--authkey', '--auth-key'] },
  { programs: 'xfreerdp xfreerdp3 wlfreerdp', attached: ['/p:'] },
];

export function byProgram<T extends { readonly programs: string }>(all: readonly T[]): ReadonlyMap<string, readonly T[]> {
  const found = new Map<string, T[]>();
  for (const one of all) {
    for (const program of one.programs.split(' ')) found.set(program, [...(found.get(program) ?? []), one]);
  }
  return found;
}

export const OPTIONS_BY_PROGRAM: ReadonlyMap<string, readonly PasswordOptions[]> = byProgram(PASSWORD_OPTIONS);

/** Which options of a program count from its word `written` on. */
export function activeBehind(written: string, active: readonly PasswordOptions[], all: readonly PasswordOptions[]): readonly PasswordOptions[] {
  const more = all.filter((options) => options.after?.split(' ').includes(written) === true && !active.includes(options));
  return more.length === 0 ? active : [...active, ...more];
}

/** Where a word says that a password stands: from this place in it on, or in the word behind it. */
export interface GivenPassword {
  readonly from: number | 'next';
  /** The password only begins behind this. */
  readonly between?: string | undefined;
}

/** The value of `option`: behind it in the same word, or `next` for the word after it. */
function valueOf(word: string, option: string): number | 'next' | undefined {
  if (word === option) return 'next';
  if (option.startsWith('--')) return word.startsWith(`${option}=`) ? option.length + 1 : undefined;
  if (/^\W/.test(option) && word.startsWith(option)) return option.length;
  return undefined;
}

/** What `word` says about a password when one of these programs is given it. */
export function* givenPasswords(word: string, options: readonly PasswordOptions[]): Generator<GivenPassword> {
  for (const { given = [], attached = [], login = [], between = ':' } of options) {
    for (const option of [...given, ...attached, ...login]) {
      const isLogin = login.includes(option);
      // `curl -sSu name:secret`
      const isLast = isLogin && option.length === 2 && /^-[A-Za-z]{2,8}$/.test(word) && word.endsWith(option[1]!);
      const from = isLast ? 'next' : valueOf(word, option);
      if (from === undefined || (from === 'next' && attached.includes(option))) continue;
      yield { from, between: isLogin ? between : undefined };
    }
  }
}

/** `/usr/bin/mysql`, `C:\bin\mysql.exe` */
export function programName(word: string): string {
  const name = word.slice(Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1);
  return name.length > 4 && name.slice(-4).toLowerCase() === '.exe' ? name.slice(0, -4) : name;
}

/** `--no-password`, `--ask-password`: an option that says what to do about a password and takes none. */
const TAKES_NOTHING: ReadonlySet<string> = new Set([
  'no', 'without', 'skip', 'ask', 'prompt', 'require', 'requires', 'required', 'use', 'print', 'show', 'display', 'allow', 'enable', 'disable', 'force', 'has', 'needs',
  'save', 'remember', 'forget', 'keep', 'ignore',
]);
/** `--delete-secret-key`, `--reset-password`: behind it stands the name of the key, the entry or the user it is about. */
const NAMES_ENTRY: ReadonlySet<string> = new Set([
  'delete', 'remove', 'list', 'edit', 'revoke', 'rotate', 'reset', 'expire', 'create', 'generate', 'gen', 'get', 'copy',
]);
/** `--sign-key`, `--import-secret-key`, but not `--import-password`. */
const NAMES_KEY: ReadonlySet<string> = new Set([
  'sign', 'lsign', 'nrsign', 'ltsign', 'tsign', 'quick', 'export', 'import', 'fetch', 'recv', 'receive', 'search', 'send', 'locate', 'trusted',
]);
/** `--nopass`, `--askpass` */
const JOINED_RE = /^(?:no|skip|ask|without|require)(?=pass|pwd|token|secret|key|cookie|cred)/i;
/** `--password-again`: the same once more. */
const AGAIN_RE = /[-_](?:again|repeat|repeated|confirm|confirmation)$/i;

/** Whether what stands behind an option of this name is a password or a key, `undefined` when it is none. */
export function strengthOfOption(name: string): NameStrength | undefined {
  const strength = nameStrength(name.replace(AGAIN_RE, ''));
  if (strength === undefined) return undefined;
  const words = splitNameWords(name);
  const first = words[0]!;
  // `--insecure-no-password`
  if (words.length > 1 && (TAKES_NOTHING.has(first) || NAMES_ENTRY.has(first) || words.includes('no'))) return undefined;
  if (words.at(-1) === 'key' && (NAMES_KEY.has(first) || first === 'default')) return undefined;
  return JOINED_RE.test(name) ? undefined : strength;
}

/** Programs that keep secrets under a name, which is what stands behind `--secret`. */
const KEEPS_SECRETS: ReadonlySet<string> = new Set(['gcloud', 'docker', 'podman', 'nerdctl', 'buildah', 'buildctl', 'docker-compose', 'kubectl', 'oc', 'helm', 'fly', 'flyctl', 'firebase', 'wrangler', 'doctl', 'modal']);
/** What these programs are told to do. Their `--password` takes a value only behind `=`. */
const ADMIN_COMMANDS_RE =
  /^(?:create|debug|drop|extended-status|flush-[a-z-]+|kill|password|ping|processlist|reload|refresh|shutdown|start-(?:slave|replica|all-slaves)|status|stop-(?:slave|replica|all-slaves)|variables|version)$/;

/** These programs, for which the word behind such an option is looked at in another way, as they stand in front of it in the same command. */
const NAMING_PROGRAM_RE = new RegExp(`(?<![\\w-])(${[...KEEPS_SECRETS, 'mysqladmin', 'mariadb-admin'].join('|')})(?=["'\\s])[^\\n;|&]*$`);
export const namingProgram = (name: string): string | undefined => (KEEPS_SECRETS.has(name) || name === 'mysqladmin' || name === 'mariadb-admin' ? name : undefined);
const MAX_COMMAND_CHARS = 1_000;

/** One of these programs, when the option at `at` stands in its command. */
export function namingProgramBefore(text: string, at: number): string | undefined {
  return NAMING_PROGRAM_RE.exec(text.slice(Math.max(0, at - MAX_COMMAND_CHARS), at))?.[1];
}

const FILE_END_RE = /\.(?:pem|key|crt|cer|der|p8|p12|pfx|jks|gpg|asc|pub|ppk|kdbx|json|ya?ml|toml|ini|conf|cnf|cfg|env|txt|sh|log|tar|t?gz|zip)$/i;
const PATH_START_RE = /^(?:~|\.{1,2})?\//;
const MAX_PATH_CHARS = 4_096;

/** `./wipe.sh`, `certs/a.pem`, `~/.ssh/id_ed25519`: the name of a file, and nothing in it that looks like a password. */
function isPath(content: string): boolean {
  if (content.length > MAX_PATH_CHARS || !/^~?[\w.@/-]+$/.test(content) || !(PATH_START_RE.test(content) || FILE_END_RE.test(content))) return false;
  return content.split('/').every((part) => !standsOutAsSecret(part.replace(FILE_END_RE, '')));
}

/** Whether `content` is something else behind the option `name` of a program: a file, a name or what the program is to do. */
export function isNoPassword(programOf: () => string | undefined, name: string, content: string): boolean {
  if (isPath(content)) return true;
  if (/^secret$/i.test(name)) return KEEPS_SECRETS.has(programOf() ?? '');
  return name === 'password' && ADMIN_COMMANDS_RE.test(content) && /^(?:mysql|mariadb-)admin$/.test(programOf() ?? '');
}

/** `-h`, `--host`, but not a password that begins with a dash. */
export const looksLikeOption = (word: string): boolean => /^--?[A-Za-z]/.test(word) && !(word.length > 6 && word[1] !== '-' && standsOutAsSecret(word.slice(1)));

const STANDS_FOR_VALUE_RE = /^(?:string|strings|str|text|value|word|name|path|file|filename|stdin|type|option|options|flag|flags|argument|parameter|switch|instead|[A-Z][A-Z_]*(?:PASSWORD|TOKEN|KEY|SECRET)|PASS|PASSWORD|TOKEN|SECRET|KEY|VALUE|STRING)$/;

/** In a description of a program such a word stands for the value: `--password string`, `--token TOKEN`. */
export const standsForValue = (content: string): boolean => STANDS_FOR_VALUE_RE.test(content);
