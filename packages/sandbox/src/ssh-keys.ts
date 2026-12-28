/**
 * Whether the server that SSH reaches under a name is this computer, by what the person's SSH knows about it: a key of this computer, or
 * whoever has signed one for that name. That also tells it where another computer stands between, and no address does then.
 */
import { createHash, randomFillSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Starts a program of the person, and gives what it says. That is empty when it fails. */
export type AskProgram = (argv: readonly string[]) => Promise<string>;

/** Where the person's SSH finds the keys of servers, by its settings. */
export interface KnownKeys {
  /** The names under which it looks for the one of this server. */
  readonly names: readonly string[];
  readonly files: readonly string[];
  /** The command that it asks as well (`KnownHostsCommand`). */
  readonly command?: string | undefined;
  /** What `%` and a letter stand for in those. */
  readonly tokens: Readonly<Record<string, string>>;
}

interface HostKey {
  readonly type: string;
  /** As it stands in `known_hosts`. */
  readonly text: string;
  readonly fingerprint: string;
}
interface HostCertificate extends HostKey {
  readonly signer: string;
  readonly names: readonly string[];
}
/** What the SSH server of this computer shows to others. */
export interface OwnKeys {
  readonly keys: readonly HostKey[];
  readonly certificates: readonly HostCertificate[];
}

const SETTINGS = '/etc/ssh';
const CERTIFICATE = '-cert-v01@openssh.com';

const textOf = (file: string): string => {
  try {
    return readFileSync(file, 'latin1');
  } catch {
    return '';
  }
};
const namesIn = (folder: string): readonly string[] => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

const fingerprintOf = (key: Uint8Array): string => `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

/** How many parts a key of this type has. */
const partsOf = (type: string): number | undefined => (type === 'ssh-ed25519' ? 1 : type === 'ssh-rsa' || type.startsWith('ecdsa-sha2-') ? 2 : undefined);

/** See `PROTOCOL.certkeys` of OpenSSH. Undefined for one that says nothing about a server at this time. */
function readCertificate(type: string, text: string): HostCertificate | undefined {
  const bytes = Buffer.from(text, 'base64');
  let at = 0;
  const number = (): number => bytes.readUInt32BE((at += 4) - 4);
  const time = (): number => Number(bytes.readBigUInt64BE((at += 8) - 8));
  const part = (): Buffer => {
    const length = number();
    return bytes.subarray(at, at += length);
  };
  const plain = type.slice(0, -CERTIFICATE.length);
  const parts = partsOf(plain);
  if (parts === undefined) return undefined;
  try {
    part();
    part();
    const start = at;
    for (let i = 0; i < parts; i += 1) part();
    const key = bytes.subarray(start, at);
    at += 8;
    if (number() !== 2) return undefined;
    part();
    const names: string[] = [];
    const end = number() + at;
    while (at < end) names.push(part().toString('latin1'));
    const [from, until, now] = [time(), time(), Date.now() / 1000];
    if (now < from || now >= until) return undefined;
    for (let i = 0; i < 3; i += 1) part();
    const length = Buffer.alloc(4);
    length.writeUInt32BE(plain.length);
    return { type, text, fingerprint: fingerprintOf(Buffer.concat([length, Buffer.from(plain), key])), signer: part().toString('base64'), names };
  } catch {
    return undefined;
  }
}

export function ownKeys(): OwnKeys {
  const files = new Set(namesIn(SETTINGS).filter((name) => /^ssh_host_.+_key(?:-cert)?\.pub$/.test(name)).map((name) => join(SETTINGS, name)));
  const more = join(SETTINGS, 'sshd_config.d');
  for (const file of [join(SETTINGS, 'sshd_config'), ...namesIn(more).map((name) => join(more, name))]) {
    for (const [, what = '', path = ''] of textOf(file).matchAll(/^[ \t]*Host(Key|Certificate)(?:[ \t]*=[ \t]*|[ \t]+)"?([^"\n]+?)"?[ \t]*$/gim)) {
      files.add(what.toLowerCase() === 'key' ? `${path}.pub` : path);
    }
  }
  const all = [...files].map((file) => textOf(file).trim().split(/\s+/));
  return {
    keys: all.flatMap(([type = '', text]) => (text === undefined || type.endsWith(CERTIFICATE) ? [] : [{ type, text, fingerprint: fingerprintOf(Buffer.from(text, 'base64')) }])),
    certificates: all.flatMap(([type = '', text]) => (text === undefined || !type.endsWith(CERTIFICATE) ? [] : readCertificate(type, text) ?? [])),
  };
}

/** Whether lines of `known_hosts` for this name are about this computer. One who signs keys does so for many, so the name has to be in it. */
function isAbout(lines: string, name: string, { keys, certificates }: OwnKeys): boolean {
  const names = [name, name.replace(/^\[(.*)\]:\d+$/, '$1')];
  return lines.split('\n').some((line) => {
    const words = line.trim().split(/\s+/);
    const mark = words[0]?.startsWith('@') ? words.shift() : undefined;
    const key = words[2];
    return mark === undefined
      ? keys.some(({ text }) => text === key)
      : mark === '@cert-authority' && certificates.some((one) => one.signer === key && names.some((known) => one.names.includes(known)));
  });
}

/** Undefined when SSH would end with an error for this. */
function filledIn(text: string, tokens: Readonly<Record<string, string>>): string | undefined {
  let isWhole = true;
  const filled = text.replace(/%([^])|\$\{([^}]*)\}/g, (_, letter: string | undefined, variable: string) => {
    const value = letter === undefined ? process.env[variable] : letter === '%' ? '%' : tokens[letter];
    if (value === undefined) isWhole = false;
    return value ?? '';
  });
  return isWhole ? filled : undefined;
}

/** As SSH takes a command apart. No shell reads it. */
const wordsOf = (command: string): readonly string[] =>
  [...command.matchAll(/(?:\\['"\\ ]|"(?:\\['"\\]|[^"])*"|'(?:\\['"\\]|[^'])*'|[^\s"'])+/g)].map(([word]) => word.replace(
    /\\(['"\\ ])|"((?:\\['"\\]|[^"])*)"|'((?:\\['"\\]|[^'])*)'/g,
    (_, one?: string, double?: string, single?: string) => one ?? (double ?? single ?? '').replace(/\\(['"\\])/g, '$1'),
  ));

/** Whether the command of the person knows a key of this computer by one of the names. */
async function isKnownToCommand(command: string, { names, tokens }: KnownKeys, own: OwnKeys, ask: AskProgram): Promise<boolean> {
  const words = wordsOf(command);
  if (!words[0]?.startsWith('/')) return false;
  const isAboutKey = words.some((word) => /%[Kft]/.test(word));
  for (const name of names) {
    const linesFor = async ({ type, text, fingerprint }: HostKey): Promise<string> => {
      const argv = words.flatMap((word) => filledIn(word, { ...tokens, H: name, I: 'HOSTNAME', t: type, K: text, f: fingerprint }) ?? []);
      return argv.length < words.length ? '' : ask(['sh', '-c', '"$@" | ssh-keygen -F "$0" -f /dev/stdin', name, ...argv]);
    };
    for (const key of [...own.keys, ...own.certificates].slice(0, isAboutKey ? undefined : 1)) {
      if (!isAbout(await linesFor(key), name, own)) continue;
      if (!isAboutKey) return true;
      // One that takes any key says nothing about this one.
      const text = Buffer.from(key.text, 'base64');
      const other = randomFillSync(text, Math.max(0, text.length - 16)).toString('base64');
      if (!(await linesFor({ ...key, text: other, fingerprint: fingerprintOf(Buffer.from(other, 'base64')) })).includes(other)) return true;
    }
  }
  return false;
}

/** Whether the person's SSH knows a key of this computer as the one of this server. */
export async function isOwnServer(own: OwnKeys, known: KnownKeys, ask: AskProgram): Promise<boolean> {
  const texts = [...own.keys.map(({ text }) => text), ...own.certificates.map(({ signer }) => signer)];
  if (texts.length === 0) return false;
  for (const named of known.files) {
    const file = filledIn(named, known.tokens)?.replace(/^~(?=\/)/, process.env['HOME']?.trim() || homedir());
    if (file === undefined) continue;
    const all = textOf(file);
    if (!texts.some((text) => all.includes(text))) continue;
    // The names can be written there so that nobody can read them.
    for (const name of known.names) if (isAbout(await ask(['ssh-keygen', '-F', name, '-f', file]), name, own)) return true;
  }
  return known.command !== undefined && isKnownToCommand(known.command, known, own, ask);
}
