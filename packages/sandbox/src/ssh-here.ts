/**
 * SSH can lead back to this computer. What it starts here for Git runs outside of every sandbox: it reads each repository that the
 * account can read which signs in, and runs the hooks of one that it writes to. As the person's own account, that is no other than a
 * folder, and a command of an agent can have written the address, or made the repository.
 */
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';
import { lookUpName } from './name-lookup.ts';
import { isOwnServer, ownKeys, type AskProgram, type KnownKeys } from './ssh-keys.ts';

/** Where SSH goes, by the settings of the person for it. */
export interface SshWay {
  readonly host: string;
  readonly port: string;
  /** Another computer or a program connects to it. */
  readonly isByOther: boolean;
  /** Undefined when SSH goes there as the person's own account, or as one that isn't known here. */
  readonly user?: string | undefined;
  readonly known: KnownKeys;
}

/** Whether a name or an address leads to this computer. One that can't be found leads nowhere. */
async function isThisComputer(host: string, signal: AbortSignal | undefined): Promise<boolean> {
  const found = await lookUpName(host, signal).catch(() => []);
  signal?.throwIfAborted();
  const own = new Set(Object.values(networkInterfaces()).flatMap((all) => all?.map(({ address }) => address) ?? []));
  return found.some(({ address }) => {
    const plain = address.replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/i, '');
    return own.has(plain) || /^(?:127\.|0\.0\.0\.0$|::1?$)/.test(plain);
  });
}

/** `~name`, as the shell of the program on the server has it. Undefined when there is no such account. */
async function homeOf(name: string, ask: AskProgram): Promise<string | undefined> {
  if (!/^\w[\w.-]*$/.test(name)) return undefined;
  const found = (await ask(['sh', '-c', `echo ~${name}`])).trim();
  return found.startsWith('/') ? found : undefined;
}

function mayChange(path: string): boolean {
  try {
    if (statSync(path).uid === process.getuid?.()) return true;
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether the person's account can change something at this path, or put something there. */
function isInReach(path: string): boolean {
  let [there, isThere] = [path, true];
  for (;;) {
    try {
      there = realpathSync(there);
      break;
    } catch {
      isThere = false;
      if (dirname(there) === there) return false;
      there = dirname(there);
    }
  }
  // For the one who may change everything, that says nothing about a path that only the server knows.
  if (!isThere && process.getuid?.() === 0) return false;
  const onTheWay = (from: string): boolean => mayChange(from) || (dirname(from) !== from && onTheWay(dirname(from)));
  // A link on the way can be put elsewhere.
  return onTheWay(there) || onTheWay(path);
}

/** Git also takes a repository by a shorter name. */
const ENDINGS = ['', '.git', '/.git', '.git/.git'];

/** The folder on this computer that a repository is, when SSH with this path leads to no more than that. */
export async function folderBehind(path: string, way: SshWay, ask: AskProgram, signal?: AbortSignal): Promise<string | undefined> {
  const own = ownKeys();
  const hasOwnKey = await isOwnServer(own, way.known, ask);
  if (!hasOwnKey && (way.isByOther || !(await isThisComputer(way.host, signal)))) return undefined;
  const { user } = way;
  const isOwnAccount = user === undefined || (await ask(['id', '-u', user])).trim() === String(process.getuid?.());
  // SSH only goes on when the server has the key that is known for it. With another one than this computer, it is a container or the like.
  if (!isOwnAccount && !hasOwnKey && own.keys.length > 0) return undefined;
  const [, name, rest] = /^~([^/]*)([^]*)$/.exec(path) ?? [];
  const from = path.startsWith('/') ? '/' : await homeOf(name || user || '', ask) ?? (isOwnAccount && !name ? homedir() : undefined);
  const folder = from === undefined ? undefined : resolve(from, rest === undefined ? path : `.${rest}`);
  if (isOwnAccount) return folder ?? path;
  return folder !== undefined && ENDINGS.some((ending) => isInReach(`${folder}${ending}`)) ? folder : undefined;
}
