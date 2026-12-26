/** Loads the SSH hosts, and says why they aren't there when they can't be read. */
import { useState } from 'react';
import type { SshHost } from '@goodvibes/contracts/ssh-runs';
import { countOf, useReadingByItself, useReadings, type WhyRead } from '../lib/readings.ts';
import { useClientCalls, type ScreenPart } from '../lib/use-client-calls.ts';
import { ReadingLine } from './ReadingLine.tsx';
import { SshHosts } from './SshHosts.tsx';
import { SwitchedOff } from './SwitchedOff.tsx';

export function SshPage({ client, call, isConnected, onNotify }: ScreenPart) {
  const [hosts, setHosts] = useState<readonly SshHost[]>([]);
  const { readings, read } = useReadings(client);
  const { tellError } = useClientCalls(client, onNotify, () => setHosts([]));
  const reading = readings['hosts'];
  const load = (why: WhyRead): Promise<void> => (
    read<{ readonly hosts: readonly SshHost[] }>('hosts', 'ssh.hosts.list', {}, (answer) => setHosts(answer.hosts), why)
  );
  useReadingByItself(client, isConnected, undefined, (why) => void load(why));

  if (reading?.isOff) {
    return (
      <SwitchedOff client={client} call={call} moduleId="mod-ssh" onOn={() => void load({ isByPerson: true })} onError={tellError}>
        Work on other computers over SSH is switched off.
      </SwitchedOff>
    );
  }
  return (
    <>
      <ReadingLine reading={reading} what="The SSH hosts" onLoad={() => void load({ isByPerson: true })} />
      {client && reading?.isShown && (
        <SshHosts
          client={client}
          isConnected={isConnected}
          hosts={hosts}
          heading={`SSH Hosts${countOf(hosts.length)} and Commands`}
          onChanged={() => load({ isChanged: true })}
          onNotify={onNotify}
        />
      )}
    </>
  );
}
