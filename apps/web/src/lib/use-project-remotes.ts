/** What the remotes of the open project lead to. The apps don't ask for anything that Git knows already. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ProjectRemotes } from '@goodvibes/contracts';
import { useReadingByItself, useReadings, type Reading, type WhyRead } from './readings.ts';

const NONE: ProjectRemotes = { repositories: [] };

export interface KnownRemotes {
  /** Missing until they are read. */
  readonly remotes: ProjectRemotes | undefined;
  readonly reading: Reading | undefined;
  readonly load: (why?: WhyRead) => void;
}

/** `cwd` is `.` when no project is open. `changes` is another value whenever the project may be on another branch. */
export function useProjectRemotes(client: GoodVibesClient | null, isConnected: boolean, cwd: string, changes?: string): KnownRemotes {
  const [known, setKnown] = useState<{ readonly client: GoodVibesClient | null; readonly cwd: string; readonly remotes: ProjectRemotes }>();
  const { readings: { remotes: reading }, read } = useReadings(client);
  const isProject = cwd !== '' && cwd !== '.';
  const load = (why: WhyRead = { isByPerson: true }): void => {
    if (isProject) void read<ProjectRemotes>('remotes', 'git.remotes', { cwd }, (remotes) => setKnown({ client, cwd, remotes }), why);
  };
  useReadingByItself(client, isConnected, changes, load, `${cwd} ${useReturns()}`);
  const isKnown = known !== undefined && known.client === client && known.cwd === cwd;
  return {
    remotes: isKnown ? known.remotes : !isProject || reading?.problem !== undefined ? NONE : undefined,
    reading,
    load,
  };
}

/** Counts how often the person came back to this window, where something they changed elsewhere may be out of date. */
export function useReturns(): number {
  const [returns, setReturns] = useState(0);
  useEffect(() => {
    const isBack = (): void => {
      if (document.visibilityState === 'visible') setReturns((n) => n + 1);
    };
    window.addEventListener('focus', isBack);
    document.addEventListener('visibilitychange', isBack);
    return () => {
      window.removeEventListener('focus', isBack);
      document.removeEventListener('visibilitychange', isBack);
    };
  }, []);
  return returns;
}
