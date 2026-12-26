/** An OpenCode server the user runs, in place of one GoodVibes starts. */
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { discardBody, requestOpenCode, withAnswerLimit, type OpenCodeGeneration, type OpenCodeServer } from './session-controls.ts';

export interface GivenOpenCodeServer {
  readonly address: string;
  readonly password?: string | undefined;
}

const MAX_ANSWER_BYTES = 64 * 1024;
/** The first versions of each generation that have what GoodVibes asks for. */
const FIRST_VERSIONS: Readonly<Record<OpenCodeGeneration, readonly [number, number, number]>> = { v1: [1, 14, 19], v2: [2, 0, 18] };

export function givenServerBase(address: string): string {
  const url = new URL(address.trim());
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/** The user name is always `opencode`, and the server reads the password as UTF-8. */
export function openCodeAuthorization(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`;
}

function versionIn(answer: unknown): string | undefined {
  const read = (value: unknown): string | undefined => {
    const version = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)['version'] : undefined;
    return typeof version === 'string' ? version : undefined;
  };
  return read(answer) ?? (answer !== null && typeof answer === 'object' ? read((answer as Record<string, unknown>)['data']) : undefined);
}

function isOlder(version: string, first: readonly [number, number, number]): boolean {
  const parts = version.split(/[.+-]/).map(Number);
  for (const [at, wanted] of first.entries()) {
    const part = parts[at] ?? 0;
    if (Number.isNaN(part) || part !== wanted) return part < wanted;
  }
  return false;
}

/** Whether the OpenCode 2 there is older than this version. */
export async function isOpenCodeV2Before(server: OpenCodeServer, first: readonly [number, number, number], signal?: AbortSignal): Promise<boolean> {
  const answer = await requestOpenCode(server, 'GET', '/api/info', { signal: signal && withAnswerLimit(signal) });
  if (!answer.ok) {
    await discardBody(answer);
    return false;
  }
  const version = versionIn(await readBoundedJsonStrict(answer, MAX_ANSWER_BYTES, 'OpenCode answer'));
  return version !== undefined && isOlder(version, first);
}

/** Which OpenCode answers there. Throws with what is wrong. */
export async function checkGivenServer(server: OpenCodeServer, signal?: AbortSignal): Promise<OpenCodeGeneration> {
  let isRefused = false;
  for (const [path, generation] of [['/global/health', 'v1'], ['/api/info', 'v2']] as const) {
    let answer: Response;
    try {
      answer = await requestOpenCode(server, 'GET', path, { signal: signal && withAnswerLimit(signal) });
    } catch (err) {
      signal?.throwIfAborted();
      throw new Error(`The OpenCode server at ${server.baseClean} does not answer.`, { cause: err });
    }
    if (!answer.ok) {
      isRefused ||= answer.status === 401 || answer.status === 403;
      await discardBody(answer);
      continue;
    }
    const version = versionIn(await readBoundedJsonStrict(answer, MAX_ANSWER_BYTES, 'OpenCode answer').catch(() => undefined));
    if (version === undefined || (generation === 'v2' && Number.parseInt(version, 10) < 2)) continue;
    const first = FIRST_VERSIONS[generation];
    if (isOlder(version, first)) {
      throw new Error(`The OpenCode server at ${server.baseClean} is version ${version}. GoodVibes needs ${first.join('.')} or newer.`);
    }
    return generation;
  }
  throw new Error(isRefused
    ? `The OpenCode server at ${server.baseClean} does not take the password of this account.`
    : `There is no OpenCode at ${server.baseClean}.`);
}
