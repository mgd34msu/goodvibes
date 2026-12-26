/** Installing and updating outside programs from a client: what is there, and how a running job goes on. */
import type { DriverId, ProgramSetup } from '@goodvibes/contracts/programs';
import type { ProgramRpcCall } from './program-models.ts';

const LOOK_EVERY_MS = 1_500;

export async function loadProgramSetups(call: ProgramRpcCall, driverId?: DriverId): Promise<readonly ProgramSetup[]> {
  const params = driverId ? { driverId } : {};
  const { programs } = await call('drivers.setup', params) as { programs: readonly ProgramSetup[] };
  return programs;
}

/** Starts an installation or update. One that runs already is joined. */
export async function beginProgramSetup(call: ProgramRpcCall, action: 'install' | 'update', driverId: DriverId): Promise<ProgramSetup> {
  const method = action === 'install' ? 'drivers.install' : 'drivers.update';
  return await call(method, { driverId }) as ProgramSetup;
}

/** Hands over each new state of a program until its job has ended, and returns the last one. */
export async function followProgramSetup(
  call: ProgramRpcCall,
  begun: ProgramSetup,
  onSetup: (setup: ProgramSetup) => void,
  isGone: () => boolean = () => false,
): Promise<ProgramSetup | undefined> {
  let setup: ProgramSetup | undefined = begun;
  while (setup) {
    onSetup(setup);
    if (setup.job?.status !== 'running') return setup;
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    if (isGone()) return undefined;
    [setup] = await loadProgramSetups(call, setup.driverId);
    if (isGone()) return undefined;
  }
  return undefined;
}

/** What is installed of a program, once its newest version is known. */
export async function withNewestVersion(
  call: ProgramRpcCall,
  read: ProgramSetup,
  isGone: () => boolean = () => false,
): Promise<ProgramSetup | undefined> {
  let setup: ProgramSetup | undefined = read;
  while (setup?.isLooking) {
    // The service lets each question wait a moment for the answer.
    [setup] = await loadProgramSetups(call, setup.driverId);
    if (isGone()) return undefined;
  }
  return setup;
}
