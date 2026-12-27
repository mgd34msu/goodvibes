import { useEffect, useState } from 'react';
import { readDeviceAddresses, type GoodVibesClient } from '@goodvibes/client-runtime';
import { addressForLinks, assessPairingOrigin } from './pairing-origin.ts';

/** The address that links and pairing codes begin with. When this app has only one that no other device can open, the service is asked for the best one that they can. */
export function useLinkAddress(client: GoodVibesClient | null): string {
  const own = addressForLinks(client);
  const isForOthers = assessPairingOrigin(own).reachableFromPhone;
  const [found, setFound] = useState<{ readonly client: GoodVibesClient; readonly address: string | undefined }>();
  useEffect(() => {
    if (!client || isForOthers) return undefined;
    let isOver = false;
    readDeviceAddresses((method, params) => client.call(method, params), own).then(([address]) => {
      if (!isOver) setFound({ client, address });
    }, () => { /* the person can enter one */ });
    return () => { isOver = true; };
  }, [client, isForOthers, own]);
  return (!isForOthers && found?.client === client && found?.address) || own;
}
