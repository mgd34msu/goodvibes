/** Loads the SSH hosts, and says why they aren't there when they can't be read. */
import { useMemo, useState } from 'react';
import type { SshHostInList } from '@goodvibes/contracts/ssh-runs';
import { OwnChanges } from '../lib/optimistic-changes.ts';
import { countOf, useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { LoadStatusLine } from './LoadStatusLine.tsx';
import { SshHosts } from './SshHosts.tsx';
import { ModuleOffNotice } from './ModuleOffNotice.tsx';

export function SshPage({ client, call, isConnected, changes, onNotify }: ScreenPart & {
  /** Another number whenever a host was added, changed or removed, or its key was shown or decided on. */
  readonly changes: number | undefined;
}) {
  const [hosts, setHosts] = useState<readonly SshHostInList[]>([]);
  const own = useMemo(() => new OwnChanges(client), [client]);
  const { readings, load: loadPart } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify, () => setHosts([]));
  const reading = readings['sshHosts'];
  const load = (why: WhyRead): void => void loadPart('sshHosts', own.reading('sshHosts', why, async (from, isNewest) => {
    const answer = await from.call<{ readonly hosts: readonly SshHostInList[] }>('ssh.hosts.list', {});
    if (!isNewest()) return false;
    setHosts(answer.hosts);
    return true;
  }), why);
  useReadingByItself(client, isConnected, changes, load);

  if (reading?.isOff) {
    return (
      <ModuleOffNotice client={client} call={call} moduleId="mod-ssh" onOn={() => load({ isByPerson: true })} onError={tellError}>
        Work on other computers over SSH is switched off.
      </ModuleOffNotice>
    );
  }
  return (
    <>
      <LoadStatusLine reading={reading} what="The SSH hosts" onLoad={() => load({ isByPerson: true })} />
      {client && reading?.isShown && (
        <SshHosts
          client={client}
          isConnected={isConnected}
          hosts={hosts}
          own={own}
          heading={`SSH Hosts${countOf(hosts.length)} and Commands`}
          onHosts={setHosts}
          onNotify={onNotify}
        />
      )}
    </>
  );
}
