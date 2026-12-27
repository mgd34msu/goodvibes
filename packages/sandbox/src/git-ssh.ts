/**
 * The SSH of the person, as their Git starts it, but nobody is there to be asked for anything. A key that isn't known yet for a server
 * is refused, and never accepted for them.
 */
import { rmSync } from 'node:fs';
import { runAsPerson } from './git-access.ts';
import { ONLY_WHERE_TRUSTED } from './git-as-person.ts';
import { addressOf, readServerAddress, repositoriesFor, type ServerRepository } from './git-remotes.ts';
import { personalSetting } from './git-ways.ts';
import { makeWorkFolder } from './private-folder.ts';
import { quote } from './shell.ts';

/** Where SSH goes, and as whom. */
export type SshTarget = Pick<ServerRepository, 'host' | 'user'>;

/**
 * What each program gets so that it asks nobody. The server gets no way to the person's SSH agent and screen, and OpenSSH ends when it
 * is gone.
 */
const QUIET = {
  ssh: `-a -x ${['BatchMode=yes', 'StrictHostKeyChecking=yes', 'SendEnv=GIT_PROTOCOL', 'ConnectTimeout=60', 'ServerAliveInterval=20', 'ServerAliveCountMax=3'].map((one) => `-o ${one}`).join(' ')}`,
  plink: '-batch',
  tortoiseplink: '-batch',
  putty: '',
  simple: '',
} as const;
const isKnown = (name: string): name is keyof typeof QUIET => name in QUIET;

export interface PersonalSsh {
  /** Which program it is. With `auto`, only trying tells. */
  readonly kind: keyof typeof QUIET | 'auto';
  /** What Git would start, for a shell. The server and what else belongs to the call stand behind it. */
  readonly plain: string;
  /** The same, so that it asks nobody. */
  readonly quiet: string;
}

/** What the person's Git starts for SSH, and which program that is, by the same signs as Git. */
export function sshOfPerson(folder: string): PersonalSsh {
  const plain = process.env['GIT_SSH_COMMAND'] || personalSetting(folder, 'core.sshcommand') || quote(process.env['GIT_SSH'] || 'ssh');
  const said = (process.env['GIT_SSH_VARIANT'] || personalSetting(folder, 'ssh.variant') || '').toLowerCase();
  const name = (/^\s*["']?(?:[^\s"']*\/)?([^\s"'/]+?)(?:\.exe)?["']?(?:\s|$)/i.exec(plain)?.[1] ?? '').toLowerCase();
  const kind = isKnown(said) ? said : isKnown(name) ? name : 'auto';
  // Something of their own around OpenSSH takes its options, and this is how Git finds out as well.
  const quiet = kind === 'auto'
    ? `gv_ssh() { if ${plain} -G localhost < /dev/null > /dev/null 2>&1; then ${plain} ${QUIET.ssh} "$@"; else ${plain} "$@"; fi; }; gv_ssh`
    : `${plain} ${QUIET[kind]}`.trimEnd();
  return { kind, plain, quiet };
}

/** For a Git of the person's own that is to ask them nothing. */
export const quietSsh = (folder: string): Readonly<Record<string, string>> => ({ GIT_SSH_COMMAND: sshOfPerson(folder).quiet });

/** For a call with these arguments. */
export const sshArgv = (command: string, args: readonly string[]): readonly string[] => ['sh', '-c', `${command} "$@"`, 'ssh', ...args];

/** The port, as this program takes it. */
export function portFlags({ kind }: PersonalSsh, port: string | undefined): readonly string[] {
  if (port === undefined) return [];
  if (kind === 'simple') throw new Error('the program that your Git settings name for SSH can\'t be told a port ("ssh.variant" is "simple")');
  return [kind === 'ssh' || kind === 'auto' ? '-p' : '-P', port];
}

/** The name and the port, as they stand in an address. */
export function partsOf({ host }: Pick<SshTarget, 'host'>): { readonly host: string; readonly port?: string | undefined } {
  const [, name = host, port] = /^\[?([^\]]+?)\]?(?::(\d+))?$/.exec(host) ?? [];
  return { host: name, port };
}

export const targetName = ({ user }: SshTarget, host: string): string => `${user === undefined ? '' : `${user}@`}${host}`;

/** What helps when SSH got nowhere. */
export function whatHelpsSsh(said: string, target: SshTarget): string | undefined {
  const { host, port } = partsOf(target);
  const name = targetName(target, host);
  const command = `ssh ${port === undefined ? '' : `-p ${port} `}${name}`;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(said)) {
    // The person's settings for SSH can have it known by another name or port.
    const knownAs = /^Host key for (\S+) has changed/m.exec(said)?.[1] ?? (port === undefined || port === '22' ? host : `[${host}]:${port}`);
    return `${host} has another key than the one this computer knows it by, and GoodVibes doesn't accept that for you. If the server really has a new one, remove the old one in a terminal with "ssh-keygen -R ${/^[\w.-]+$/.test(knownAs) ? knownAs : quote(knownAs)}" and connect once with "${command}".`;
  }
  if (/^Host key verification failed\.|^No \S+ host key is known for /m.test(said)) {
    return `This computer doesn't know the key of ${host} yet, and GoodVibes doesn't accept one for you. Connect once in a terminal with "${command}", compare the key with the one that ${host} publishes, and try it again.`;
  }
  if (/Permission denied \(/.test(said)) {
    return `This computer has no SSH key that ${name} takes without asking. Give the server the public one, or, if the key has a passphrase, hand it to your SSH agent with "ssh-add", and try it again.`;
  }
  return undefined;
}

/** The same, for a Git that has gone to a remote of the project in this folder. */
export function whatHelpsSshFrom(folder: string, said: string): string | undefined {
  const found = repositoriesFor([folder]);
  if (typeof found !== 'object') return undefined;
  const remotes = found.known.filter(({ protocol }) => protocol === 'ssh');
  const remote = remotes.find((one) => said.includes(partsOf(one).host)) ?? remotes[0];
  return remote && whatHelpsSsh(said, remote);
}

export const OWN_SSH ='The settings of this repository say themselves what SSH is to be started with ("core.sshCommand"). A command of an agent can have written that, so GoodVibes only takes it from your own settings, and signs in nowhere from here. If it is right, put it there too, with the same value: git config --global core.sshCommand <value>';

/** Where a remote leads over SSH, by the settings of the person for SSH. */
export interface SshPlace {
  readonly host: string;
  readonly port: string;
  /** Another computer or a program connects to it. */
  readonly isByOther: boolean;
}

/**
 * Where a push over SSH from this folder to this address of a remote goes. It throws, in words for the person, where GoodVibes doesn't
 * sign in for one: the settings of the repository may not lead anywhere else, or say what SSH is started with.
 */
export async function placeOfSshRemote(folder: string, address: string, signal?: AbortSignal): Promise<SshPlace> {
  const found = repositoriesFor([folder]);
  if (found === 'not trusted') throw new Error(ONLY_WHERE_TRUSTED);
  const target = readServerAddress(address);
  const repository = found && target && found.known.find((one) => one.canPush && !one.isForFiles && one.user === target.user && addressOf(one) === addressOf(target));
  if (!found || !repository) {
    throw new Error(`The settings of this repository send Git to ${address}, which none of its remotes names ("url.<address>.insteadOf"). A command of an agent can have written that, so GoodVibes only takes it from your own settings. If it is right, put it there too: git config --global url.<address>.insteadOf <value>`);
  }
  if (found.hasOwnSsh) throw new Error(OWN_SSH);
  if (!Bun.which('bash')) throw new Error('GoodVibes needs the program "bash" to push over SSH, and this computer has none. Install it, and try it again.');
  const ssh = sshOfPerson(repository.folder);
  const { host, port } = partsOf(repository);
  const flags = portFlags(ssh, port);
  let said = '';
  if (ssh.kind === 'ssh' || ssh.kind === 'auto') {
    const work = makeWorkFolder();
    try {
      said = await runAsPerson(sshArgv(ssh.plain, ['-G', ...flags, targetName(repository, host)]), repository.folder, work, signal);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  const value = (name: string): string | undefined => new RegExp(`^${name} (.+)$`, 'm').exec(said)?.[1];
  return { host: value('hostname') ?? host, port: value('port') ?? port ?? '22', isByOther: value('proxycommand') !== undefined || value('proxyjump') !== undefined };
}
