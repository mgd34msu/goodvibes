/**
 * The MCP servers `agy` starts by itself for a profile. A prompt gets the tools of those that are up when
 * it begins and never learns of the others, so the first one waits for them.
 */
import { closeSync, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { askLocalPort } from '@goodvibes/driver-core';
import { TO_READ } from '@goodvibes/sandbox';
import { readOwnFile } from './managed-folders.ts';
import type { AntigravityProfilePaths } from './profile.ts';

const WAIT_LIMIT_MS = 10_000;
/** The answer comes from this machine and costs next to nothing, so it is asked for often. */
const ASK_EVERY_MS = 80;

/** What a server ends up in; before that it is still starting. */
const SETTLED: ReadonlySet<unknown> = new Set([
  'MCP_SERVER_STATUS_READY',
  'MCP_SERVER_STATUS_ERROR',
  'MCP_SERVER_STATUS_DISABLED_BY_ADMIN',
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Whether there is such a file, and what is in it when that can be read. It may be a link, as `agy` follows one too. Of what
 * is in there, only the names of the servers are taken.
 */
function readJson(path: string): { readonly exists: boolean; readonly content?: Record<string, unknown> | undefined } {
  let text: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, TO_READ);
    // From a pipe, one would wait for good.
    if (!fstatSync(fd).isFile()) return { exists: true };
    text = readFileSync(fd, 'utf8');
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    return { exists: code !== 'ENOENT' && code !== 'ENOTDIR' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  try {
    return { exists: true, content: asRecord(JSON.parse(text.replace(/^\uFEFF/, ''))) };
  } catch {
    return { exists: true };
  }
}

function serversIn(configFile: string): readonly string[] {
  const servers = asRecord(readJson(configFile).content?.['mcpServers']) ?? {};
  return Object.keys(servers).filter((name) => asRecord(servers[name])?.['disabled'] !== true);
}

function isPluginOn(folder: string, wish: unknown): boolean {
  if (wish === false) return false;
  for (const place of ['.antigravity-plugin', '.gemini-plugin', '.']) {
    const { exists, content } = readJson(join(folder, place, 'plugin.json'));
    if (exists) return content !== undefined && (wish === true || content['disabled'] !== true);
  }
  return false;
}

/** The names of the servers `agy` starts for the profile, those of its plugins included. */
export function profileMcpServerNames(geminiDir: string): ReadonlySet<string> {
  const config = join(geminiDir, 'config');
  const names = new Set(serversIn(join(config, 'mcp_config.json')));
  const wishes = asRecord(readJson(join(config, 'config.json')).content?.['plugins']);
  let plugins: readonly string[] = [];
  try {
    plugins = readdirSync(join(config, 'plugins'));
  } catch {
    // The profile has no plugins.
  }
  for (const plugin of plugins) {
    const folder = join(config, 'plugins', plugin);
    if (!isPluginOn(folder, asRecord(wishes?.[plugin])?.['enabled'])) continue;
    for (const server of serversIn(join(folder, 'mcp_config.json'))) names.add(`${plugin}_${server}`);
  }
  return names;
}

/** The port on this machine where the running `agy` says what its servers are doing. */
function portInLog({ profileDir }: Pick<AntigravityProfilePaths, 'profileDir'>, logFile: string): number | undefined {
  const log = readOwnFile(profileDir, logFile)?.toString('utf8') ?? '';
  const line = /server\.go.*Language server listening on random port at (\d{1,5}) for HTTP(?!S)/.exec(log);
  const port = Number(line?.[1]);
  return port >= 1 && port <= 65_535 ? port : undefined;
}

async function settledServers(port: number, signal: AbortSignal): Promise<ReadonlySet<unknown>> {
  const { status, body } = await askLocalPort(port, {
    method: 'POST',
    path: '/exa.language_server_pb.LanguageServerService/GetMcpServerStates',
    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' },
    body: '{}',
  }, signal);
  const answer = status === 200 ? asRecord(JSON.parse(body)) : undefined;
  if (!answer) throw new Error('This is no list of servers');
  // An empty list is left out of the answer: `agy` has not come to its servers yet.
  const states: readonly unknown[] = Array.isArray(answer['states']) ? answer['states'] : [];
  const settled = new Set<unknown>();
  for (const state of states) {
    const { status: reached, spec } = asRecord(state) ?? {};
    if (SETTLED.has(reached)) settled.add(asRecord(spec)?.['serverName']);
  }
  return settled;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener('abort', end, { once: true });
  });
}

/** Waits until each of the profile's servers has started or failed. Whatever goes wrong only ends the wait. */
export async function profileMcpServersSettled(
  paths: Pick<AntigravityProfilePaths, 'profileDir' | 'geminiDir'>,
  logFile: string,
  stopped: AbortSignal,
): Promise<void> {
  try {
    const names = [...profileMcpServerNames(paths.geminiDir)];
    const port = names.length > 0 ? portInLog(paths, logFile) : undefined;
    if (port === undefined) return;
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(WAIT_LIMIT_MS)]);
    while (!signal.aborted) {
      const settled = await settledServers(port, signal);
      if (names.every((name) => settled.has(name))) return;
      await pause(ASK_EVERY_MS, signal);
    }
  } catch {
    // The prompt goes out with the tools that are there.
  }
}
