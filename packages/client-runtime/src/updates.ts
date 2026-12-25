/** Updating GoodVibes from a client: what is there, and how a running update goes on. */
import type { UpdateOverview } from '@goodvibes/contracts';
import type { ProgramRpcCall } from './program-models.ts';
import { GoodVibesRpcError } from './rpc-error.ts';

const LOOK_TIMEOUT_MS = 90_000;
const LOOK_EVERY_MS = 1_000;

/** One line on the version, for a settings page or the terminal. It says also why the newest one is not installed. */
export function versionLine({ installed, newest, isNewer, problem }: UpdateOverview): string {
  if (isNewer) return [`${installed}. ${newest} is out.`, problem?.message].filter(Boolean).join(' ');
  return newest === undefined ? installed : `${installed}, the newest`;
}

/** What the service knows about its version, and how an update goes on. */
export async function readUpdate(call: ProgramRpcCall): Promise<UpdateOverview> {
  const overview = await call('daemon.update.status', {}, { timeoutMs: LOOK_TIMEOUT_MS }) as Partial<UpdateOverview>;
  const { installed, isNewer = false } = overview;
  if (installed === undefined) throw new GoodVibesRpcError('GoodVibes on this host is too old to be updated from here');
  return { ...overview, installed, isNewer };
}

/** Asks for the newest version. `isFresh` asks now, otherwise an answer of the last hour will do. */
export async function lookForUpdate(call: ProgramRpcCall, isFresh: boolean): Promise<UpdateOverview> {
  // An older host would install the update instead.
  await readUpdate(call);
  return await call('daemon.update.check', { fresh: isFresh }, { timeoutMs: LOOK_TIMEOUT_MS }) as UpdateOverview;
}

/** Starts the update. One that runs already is joined. */
export async function beginUpdate(call: ProgramRpcCall): Promise<UpdateOverview> {
  return await call('daemon.update.install', {}) as UpdateOverview;
}

/** Hands over each new state of an update until it has ended, over the restart of the service. */
export async function followUpdate(
  call: ProgramRpcCall,
  begun: UpdateOverview,
  onOverview: (overview: UpdateOverview) => void,
  isGone: () => boolean = () => false,
): Promise<UpdateOverview | undefined> {
  let overview = begun;
  while (true) {
    onOverview(overview);
    if (overview.job?.status !== 'running') return overview;
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    if (isGone()) return undefined;
    try {
      overview = await readUpdate(call);
    } catch (err) {
      // 503 comes from a service that is just ending, 401 from the next one until this client has signed in again.
      if (err instanceof GoodVibesRpcError && err.status !== 503 && err.status !== 401) throw err;
      overview = { ...overview, job: { status: 'running', message: 'No connection. GoodVibes installs the update and restarts' } };
    }
    if (isGone()) return undefined;
  }
}
