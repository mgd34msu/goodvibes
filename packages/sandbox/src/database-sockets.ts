import { lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Mount } from './mounts.ts';
import { resolveRealOrParent } from './paths.ts';

/**
 * The sockets of the databases on this computer. A command reaches no other socket of a program outside its sandbox: many
 * of those start programs for whoever asks. But `psql`, `mysql` and their libraries connect this way when no host is
 * named, so a test run or a migration needs them.
 *
 * Each is known by its exact name in one of the usual places: PostgreSQL and PgBouncer, MySQL and MariaDB, Redis and
 * Valkey, MongoDB, memcached.
 */
const PLAIN_NAMES = ['mysql.sock', 'mysqlx.sock', 'mysqld.sock', 'mariadb.sock', 'redis.sock', 'redis-server.sock', 'valkey.sock', 'valkey-server.sock', 'memcached.sock'];
const NAME = `(${PLAIN_NAMES.map((name) => name.replace('.', '\\.')).join('|')}|\\.s\\.PGSQL\\.[0-9]+|mongodb-[0-9]+\\.sock)`;
/** What the folders are called that hold nothing else. */
const OWN_FOLDERS = ['postgresql', 'pgbouncer', 'mysqld', 'mysql', 'mariadb', 'redis', 'valkey', 'mongodb', 'memcached'];
const PLACES = [
  '/tmp', '/run', '/var', '/var/run', '/var/lib', '/opt/lampp/var',
  // Homebrew, MAMP and XAMPP on macOS.
  '/opt/homebrew/var', '/opt/homebrew/var/run', '/usr/local/var', '/usr/local/var/run', '/Applications/MAMP/tmp', '/Applications/XAMPP/xamppfiles/var',
];

/** The real path of any of them, for a regular expression of any kind. */
export const DATABASE_SOCKETS = `(/private)?(${PLACES.join('|')})(/(${OWN_FOLDERS.join('|')}))?/${NAME}`;

const isName = new RegExp(`^${NAME}$`);

const namesIn = (folder: string): readonly string[] => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

const isSocket = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSocket() ?? false;

/**
 * `/tmp` can hold thousands of files, and listing them would take milliseconds with every command. So only the ports are
 * looked at that such servers have by themselves, and the ones after them, for several servers on one computer.
 */
const NAMES_IN_TMP = [
  ...PLAIN_NAMES,
  ...[5432, 5433, 5434, 5435, 5436, 5437, 5438, 5439, 5440, 6432].map((port) => `.s.PGSQL.${port}`),
  ...[27017, 27018, 27019].map((port) => `mongodb-${port}.sock`),
];

/**
 * The ones there are on Linux right now. A folder that holds nothing else is named instead of what is in it, so that a
 * command finds a database again that is started anew meanwhile.
 */
export function databaseSockets(): readonly string[] {
  const inRun = namesIn('/run');
  const socketsIn = (folder: string, names = namesIn(folder)): readonly string[] => names.filter((name) => isName.test(name)).map((name) => join(folder, name)).filter(isSocket);
  return [
    ...OWN_FOLDERS.flatMap((name) => (inRun.includes(name) && socketsIn(join('/run', name)).length > 0 ? [join('/run', name)] : [])),
    ...socketsIn('/run', inRun),
    ...socketsIn('/var/lib/mysql'),
    ...socketsIn('/opt/lampp/var/mysql'),
    ...socketsIn('/tmp', NAMES_IN_TMP),
  ];
}

/** How a command sees them that has a `/tmp` of its own. `tmp` is where that lies, if it lasts longer than the command. */
export function databaseMounts(tmp: string | undefined): readonly Mount[] {
  const paths = databaseSockets().filter((path) => {
    // The commands may have a database of their own there. An empty file is only what an earlier one was mounted on.
    const own = tmp && path.startsWith('/tmp/') ? lstatSync(join(tmp, path.slice('/tmp/'.length)), { throwIfNoEntry: false }) : undefined;
    return !own || (own.isFile() && own.size === 0);
  });
  // `/opt` is shown as it is, with the links in it.
  const mounts: Mount[] = paths.map((path) => ({ kind: 'ro-bind-try', source: resolveRealOrParent(path), path: path.startsWith('/opt/') ? resolveRealOrParent(path) : path }));
  // The clients on Debian look there.
  if (paths.some((path) => path.startsWith('/run/')) && isLinkTo('/var/run', '/run')) mounts.push({ kind: 'symlink', source: '/run', path: '/var/run' });
  return mounts;
}

function isLinkTo(path: string, target: string): boolean {
  try {
    return resolve(path, '..', readlinkSync(path)) === target;
  } catch {
    return false;
  }
}
