/**
 * The keys by which the registered hosts are known again. They stand where `ssh` itself keeps them, so a host that the
 * person knows from their terminal is known here too, and the other way round.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { ipAddressOf } from '@goodvibes/contracts/ssh-names';
import type { SshHostKey, SshKey } from '@goodvibes/contracts/ssh-runs';
import { ensurePrivateSafeTmpCwd, runContained, writeAllSync } from '@goodvibes/sandbox';
import { inOption, NO_WAY_THERE, reasonIn, runSsh, takeText, type SshRunner, type SshTarget } from './commands.ts';

interface KnownKey extends SshKey {
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly isOwn: boolean;
  /** It must not be trusted any more, whoever shows it. */
  readonly isRevoked: boolean;
}

const trusted = (known: readonly KnownKey[]): KnownKey[] => known.filter(({ isRevoked }) => !isRevoked);

function assertNotRevoked(host: string, key: string, known: readonly KnownKey[]): void {
  const revoked = known.find((one) => one.isRevoked && one.key === key);
  if (revoked) throw new Error(`${host} shows the key ${revoked.kind} ${revoked.fingerprint}, which is marked as revoked in ${revoked.file}, line ${revoked.line}. Nothing runs there while it has this key.`);
}

/** An address with the name of its network card, as ssh writes it, where it is given with the number of that card: fe80::1%2. */
function withCardNamed(address: string): string {
  const [, before, number] = /^(fe[89ab][\da-f]:.*%)(\d+)$/i.exec(address) ?? [];
  if (before === undefined) return address;
  const cards = networkInterfaces();
  if (Object.hasOwn(cards, number ?? '')) return address;
  const [name] = Object.entries(cards).find(([, all]) => all?.some((one) => one.family === 'IPv6' && one.scopeid === Number(number))) ?? [];
  return name === undefined ? address : `${before}${name}`;
}

/** The name under which ssh keeps the key of a host. */
export function nameInSsh(host: string, port: number): string {
  const name = withCardNamed(ipAddressOf(host) ?? host).toLowerCase();
  return port === 22 ? name : `[${name}]:${port}`;
}

/** The key as ssh shows it, or nothing when it is none. */
function shownAs(key: string): SshKey | undefined {
  const [type = '', base64 = ''] = key.split(' ');
  const bytes = Buffer.from(base64, 'base64');
  // The key begins with its own kind.
  if (!type || bytes.length < 4 + type.length || bytes.toString('latin1', 4, 4 + bytes.readUInt32BE(0)) !== type) return undefined;
  const kind = /^(?:sk-)?(?:ssh|ecdsa)-(ed25519|rsa|dss|sha2)/.exec(type)?.[1]?.replace('sha2', 'ecdsa').replace('dss', 'dsa').toUpperCase() ?? type;
  return {
    kind: type.startsWith('sk-') ? `${kind}-SK` : kind,
    fingerprint: `SHA256:${createHash('sha256').update(bytes).digest('base64').replace(/=+$/, '')}`,
  };
}

/** Keys of the kinds that are known already are asked for first, as ssh does it: only they can be compared. */
function sameKinds(known: readonly KnownKey[]): string[] {
  const types = new Set(trusted(known).map(({ key }) => key.slice(0, key.indexOf(' '))));
  const wanted = [...types].flatMap((type) => (type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256'] : [type]));
  return wanted.length > 0 ? ['-o', `HostKeyAlgorithms=^${wanted.join(',')}`] : [];
}

async function saidBy(argv: readonly string[], signal: AbortSignal | undefined): Promise<string> {
  try {
    const { stdout } = await runContained(argv, { cwd: ensurePrivateSafeTmpCwd('goodvibes-ssh'), signal });
    return stdout;
  } catch {
    return '';
  }
}

/** The two files of one kind, the second of which is called as the first with a 2 behind it. */
function filesIn(said: string, kind: 'user' | 'global'): readonly string[] {
  const listed = new RegExp(`^${kind}knownhostsfile (.+)$`, 'm').exec(said)?.[1] ?? '';
  const [, first] = /^(.+) \1[2]$/.exec(listed) ?? [];
  return first === undefined ? listed.split(' ').filter(Boolean) : [first, `${first}2`];
}

export class HostKeys {
  private places: { readonly own: readonly string[]; readonly forAll: readonly string[] } | undefined;

  constructor(private readonly run: SshRunner = runSsh, homeDir?: string) {
    if (homeDir !== undefined) this.places = { own: [join(homeDir, '.ssh', 'known_hosts')], forAll: [] };
  }

  /**
   * The name to look a host up by. One on another port than 22 is also known by its name alone, as for ssh, as long as
   * there is no key for that port. When `signal` ends it, what it gives doesn't count.
   */
  async nameFor(host: string, port: number, signal?: AbortSignal): Promise<string> {
    const name = nameInSsh(host, port);
    if (port === 22 || (await this.known(name, signal)).length > 0) return name;
    const bare = nameInSsh(host, 22);
    return (await this.known(bare, signal)).length > 0 ? bare : name;
  }

  /** The key that a host shows at one of its addresses, when that is not one that is known for it. */
  async unknownAt(target: SshTarget, address: string, signal?: AbortSignal): Promise<SshHostKey | undefined> {
    const known = await this.known(target.knownAs, signal);
    const { key } = await this.ask(target, address, known, signal);
    return key === undefined ? undefined : this.compared(target, key, known);
  }

  /** The same at the first address that answers. */
  async check(target: SshTarget, signal?: AbortSignal): Promise<SshHostKey | undefined> {
    const known = await this.known(target.knownAs, signal);
    for (const [index, address] of target.addresses.entries()) {
      const { key, said } = await this.ask(target, address, known, signal);
      if (key !== undefined) return this.compared(target, key, known);
      if (index === target.addresses.length - 1 || !NO_WAY_THERE.test(said) || signal?.aborted) {
        throw new Error(`There was no connection to ${target.host}: ${reasonIn(said) || 'ssh gave no reason'}`);
      }
    }
    return undefined;
  }

  /** How it stands now with a key that a host has shown before. Nothing for one that is known or revoked since. */
  async compareAgain(target: Pick<SshTarget, 'host' | 'knownAs' | 'port'>, key: string): Promise<SshHostKey | undefined> {
    return this.compared(target, key, await this.known(target.knownAs)).catch(() => undefined);
  }

  /** From now on this key is the one by which the host is known. */
  async trust({ host, knownAs }: Pick<SshTarget, 'host' | 'knownAs'>, key: string): Promise<void> {
    if (!shownAs(key)) throw new Error('This is not the key of a host.');
    const all = await this.known(knownAs);
    assertNotRevoked(host, key, all);
    const known = trusted(all);
    if (known.some((other) => other.key === key)) return;
    if (known.length > 0) throw new Error(`Another key is known for ${host}. That one has to be forgotten first.`);
    const { own: [file] } = await this.files();
    if (file === undefined) throw new Error('ssh could not be asked where it keeps the keys of hosts. Is it installed on this computer?');
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const fd = openSync(file, 'a+', 0o600);
      try {
        const { size } = fstatSync(fd);
        const last = Buffer.alloc(1);
        if (size > 0) readSync(fd, last, 0, 1, size - 1);
        writeAllSync(fd, Buffer.from(`${size > 0 && last[0] !== 10 ? '\n' : ''}${knownAs} ${key}\n`));
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      throw new Error(`The key could not be written to ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The host is a new one again. */
  async forget({ host, knownAs }: Pick<SshTarget, 'host' | 'knownAs'>): Promise<void> {
    const known = trusted(await this.known(knownAs));
    const other = known.find(({ isOwn }) => !isOwn);
    if (other) throw new Error(`The key of ${host} stands in ${other.file}, line ${other.line}, where only the administrator of this computer can remove it.`);
    for (const file of new Set(known.map((one) => one.file))) {
      // ssh-keygen replaces the file, so it gets the one that a link leads to.
      await runContained(['ssh-keygen', '-R', knownAs, '-f', realpathSync(file)], { cwd: ensurePrivateSafeTmpCwd('goodvibes-ssh') });
    }
    const [left] = trusted(await this.known(knownAs));
    if (left) throw new Error(`The key of ${host} could not be removed from ${left.file}, line ${left.line}.`);
  }

  private async compared({ host, knownAs, port }: Pick<SshTarget, 'host' | 'knownAs' | 'port'>, key: string, known: readonly KnownKey[]): Promise<SshHostKey | undefined> {
    const shown = shownAs(key);
    if (!shown) throw new Error(`${host} shows a key that ssh doesn't describe.`);
    // One on another port is also known by the key of its name alone.
    const byName = port === 22 ? [] : await this.known(knownAs.replace(/^\[(.*)\]:\d+$/, '$1'));
    assertNotRevoked(host, key, [...known, ...byName]);
    if ([...known, ...byName].some((one) => one.key === key)) return undefined;
    return { ...shown, name: knownAs, key, known: trusted(known).map(({ kind, fingerprint, file, line, isOwn }) => ({ kind, fingerprint, file, line, isOwn })) };
  }

  /** Lets ssh connect and write down the key it is shown, in a file that is only for that. Nobody signs in. */
  private async ask({ username, options }: SshTarget, address: string, known: readonly KnownKey[], signal: AbortSignal = new AbortController().signal): Promise<{ readonly key?: string; readonly said: string }> {
    const folder = mkdtempSync(join(ensurePrivateSafeTmpCwd('goodvibes-ssh'), 'key-'));
    const [file, log] = [join(folder, 'known_hosts'), join(folder, 'log')];
    try {
      const { stderr = '' } = await this.run([
        // Of each option ssh takes the first one it is given.
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', `UserKnownHostsFile=${inOption(file)}`,
        '-o', 'GlobalKnownHostsFile=/dev/null',
        '-o', 'PreferredAuthentications=none',
        ...sameKinds(known),
        ...options,
        '-n',
        '-o', 'ConnectTimeout=30',
        '-o', 'LogLevel=VERBOSE',
        '-E', log,
        '--', `${username}@${address}`, 'true',
      ], { signal, onOutput: () => {}, onErrorOutput: () => {} });
      const [, key] = /^\S+ (\S+ \S+)/.exec(existsSync(file) ? readFileSync(file, 'utf8') : '') ?? [];
      return { ...(key === undefined ? {} : { key }), said: `${takeText(log)}\n${stderr}` };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  /** ssh takes the home folder of the account, whatever `HOME` says, so it is asked. */
  private async files(signal?: AbortSignal): Promise<{ readonly own: readonly string[]; readonly forAll: readonly string[] }> {
    if (this.places) return this.places;
    const said = await saidBy(['ssh', '-F', '/dev/null', '-G', '--', 'any'], signal);
    const places = { own: filesIn(said, 'user'), forAll: filesIn(said, 'global') };
    if (places.own.length > 0) this.places = places;
    return places;
  }

  /** All keys under a name, in the files of the person and in those for the whole computer. When `signal` ends it, some can be missing. */
  private async known(name: string, signal?: AbortSignal): Promise<KnownKey[]> {
    const { own, forAll } = await this.files(signal);
    const keys: KnownKey[] = [];
    for (const file of [...own, ...forAll]) {
      if (!existsSync(file)) continue;
      let line = 0;
      for (const text of (await saidBy(['ssh-keygen', '-F', name, '-f', file], signal)).split('\n')) {
        const found = /^# Host .* found: line (\d+)/.exec(text)?.[1];
        if (found) line = Number(found);
        // The other lines that begin with @ are about certificates.
        const [, revoked, key] = /^(@revoked )?[^#@\s]\S* (\S+ \S+)/.exec(text) ?? [];
        const shown = key === undefined ? undefined : shownAs(key);
        if (key !== undefined && shown) keys.push({ ...shown, key, file, line, isOwn: own.includes(file), isRevoked: revoked !== undefined });
      }
    }
    return keys;
  }
}
