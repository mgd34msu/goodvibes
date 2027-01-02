import { useEffect, useRef, useState } from 'react';
import {
  beginProgramSetup,
  followProgramSetup,
  loadProgramSetups,
  setupProgress,
  withNewestVersion,
  type GoodVibesClient,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  programSetupAction,
  programVersionLine,
  updateForTerminal,
  type DriverId,
  type ProgramSetup,
} from '@goodvibes/contracts/programs';
import { WithFullRights } from '../lib/rights.ts';

export interface ProgramSetups {
  readonly of: (driverId: string) => ProgramSetup | undefined;
  readonly begin: (action: 'install' | 'update', driverId: DriverId) => void;
  readonly cancel: (driverId: DriverId) => void;
  readonly removeCopy: (driverId: DriverId) => void;
}

/** What is installed of the outside programs, read when the settings open and followed while a job runs. */
export function useProgramSetups(input: {
  readonly client: GoodVibesClient | null;
  readonly isShown: boolean;
  /** Without it, all programs. */
  readonly driverId?: DriverId | undefined;
  /** For what changes the machine: asks to confirm a sign-in when the host wants that. */
  readonly callWithStepUp: ProgramRpcCall;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onError: (err: unknown) => void;
  /** Another version of the program is installed now, or none. */
  readonly onChanged: (driverId: DriverId) => void;
}): ProgramSetups {
  const { client, isShown, callWithStepUp, onNotify, onError, onChanged } = input;
  const [setups, setSetups] = useState<ReadonlyMap<string, ProgramSetup>>(new Map());
  /** The page as it is open now; an answer for an earlier one is dropped. */
  const page = useRef<{ readonly client: GoodVibesClient; readonly followed: Set<string> } | null>(null);

  const show = (setup: ProgramSetup): void => setSetups((known) => new Map(known).set(setup.driverId, setup));

  const follow = async (begun: ProgramSetup): Promise<void> => {
    const open = page.current;
    if (!open || open.followed.has(begun.driverId)) return;
    open.followed.add(begun.driverId);
    try {
      const ended = await followProgramSetup(
        (method, params, options) => open.client.call(method, params, options),
        begun,
        (setup) => { if (page.current === open) show(setup); },
        () => page.current !== open,
      );
      if (!ended?.job || page.current !== open) return;
      void askForNewest(ended);
      const { status, message } = ended.job;
      onNotify(message, status === 'done' ? 'success' : status === 'failed' ? 'error' : 'info');
      onChanged(begun.driverId);
      await open.client.refreshDrivers();
    } catch (err) {
      if (page.current === open) onError(err);
    } finally {
      open.followed.delete(begun.driverId);
    }
  };

  const read = async (): Promise<void> => {
    const open = page.current;
    if (!open) return;
    const programs = await loadProgramSetups((method, params, options) => open.client.call(method, params, options), input.driverId);
    if (page.current !== open) return;
    setSetups(new Map(programs.map((setup) => [setup.driverId, setup])));
    for (const setup of programs) void (setup.job?.status === 'running' ? follow(setup) : askForNewest(setup));
  };

  const askForNewest = async (setup: ProgramSetup): Promise<void> => {
    const open = page.current;
    if (!open || !setup.isLooking) return;
    const known = await withNewestVersion(
      (method, params, options) => open.client.call(method, params, options),
      setup,
      () => page.current !== open,
    ).catch(() => undefined);
    if (known && page.current === open) show(known);
  };

  useEffect(() => {
    if (!client || !isShown) return undefined;
    const open = { client, followed: new Set<string>() };
    page.current = open;
    setSetups(new Map());
    // A host of an older version has nothing to say here.
    void read().catch(() => {});
    return () => { if (page.current === open) page.current = null; };
  }, [client, isShown]);

  const attempt = async (work: () => Promise<void>): Promise<void> => {
    const open = page.current;
    try {
      await work();
    } catch (err) {
      if (page.current === open) onError(err);
    }
  };

  return {
    of: (driverId) => setups.get(driverId),
    begin: (action, driverId) => void attempt(async () => follow(await beginProgramSetup(callWithStepUp, action, driverId))),
    cancel: (driverId) => void attempt(async () => { await callWithStepUp('drivers.cancelInstall', { driverId }); }),
    removeCopy: (driverId) => void attempt(async () => {
      await callWithStepUp('drivers.removeCopy', { driverId });
      await read();
      onChanged(driverId);
      await page.current?.client.refreshDrivers();
    }),
  };
}

/** The version of a program, with the way to install or update it. */
export function ProgramSetupLine({ setup, setups }: { readonly setup: ProgramSetup; readonly setups: ProgramSetups }) {
  const { driverId, name, job } = setup;
  const isRunning = job?.status === 'running';
  const action = programSetupAction(setup);
  const terminalCommand = updateForTerminal(setup);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
      <div className="gv-row-between">
        <span className="gv-muted">{programVersionLine(setup)}</span>
        <WithFullRights><div className="gv-row">
          {action && (
            <button
              type="button"
              className="gv-btn"
              title={action === 'install' ? setup.installCommand : setup.update?.command}
              onClick={() => setups.begin(action, driverId)}
            >
              {action === 'install' ? `Install ${name}` : `Update to ${setup.newestVersion}`}
            </button>
          )}
          {isRunning && job.canCancel && (
            <button type="button" className="gv-btn" onClick={() => setups.cancel(driverId)}>Cancel</button>
          )}
          {setup.isOwnCopy && !isRunning && (
            <button type="button" className="gv-btn" onClick={() => setups.removeCopy(driverId)}>Remove copy</button>
          )}
        </div></WithFullRights>
      </div>
      {setup.problem && <span style={{ color: 'var(--warn)' }}>{setup.problem}</span>}
      {action === 'install' && (
        <WithFullRights>
          <span className="gv-muted">Runs the model provider’s own installer: <code className="gv-mono">{setup.installCommand}</code></span>
        </WithFullRights>
      )}
      {terminalCommand && (
        <span className="gv-muted">Update it in a terminal: <code className="gv-mono">{terminalCommand}</code></span>
      )}
      {job && (
        <div style={{ color: job.status === 'failed' ? 'var(--warn)' : 'var(--text-2)' }}>
          <span role="status">{job.message}</span>
          {setupProgress(job) && <span className="gv-muted">{` ${setupProgress(job)}`}</span>}
        </div>
      )}
    </div>
  );
}
