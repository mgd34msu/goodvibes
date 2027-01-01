/** Reads the user's name, picture and links, and again whenever they change, for every part of the page that shows them. Shows nothing itself. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { loadOwnerDetails, loadOwnerPicture, type GoodVibesClient, type OwnerDetails } from '@goodvibes/client-runtime';
import { callOf } from '../lib/sequential-passkey.ts';
import { useActiveClientStore, useClientStore, type ClientStore } from '../lib/client-store.ts';
import { showOwner } from '../lib/owner-state.ts';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { useOnChange } from '../lib/use-on-change.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';

interface KeeperProps {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
}

function Keeper({ store, client, isConnected }: KeeperProps & { readonly store: ClientStore }) {
  const [details, setDetails] = useState<OwnerDetails>();
  const [picture, setPicture] = useState<{ readonly id: string; readonly address: string }>();
  const changes = useClientStore(store, (now) => now.listChanges?.owner);
  const { readings, load } = useReadings(client);
  /** Counts what the user changes, so that an answer from before doesn't go over it. */
  const changed = useRef(0);
  useOnChange([client], () => {
    changed.current += 1;
    setDetails(undefined);
    setPicture(undefined);
  });

  const read = (why: WhyRead): Promise<void> => load('owner', async (from, isNewest) => {
    const before = changed.current;
    const next = await loadOwnerDetails(callOf(from));
    if (!isNewest() || before !== changed.current) return false;
    setDetails(next);
    return true;
  }, why);
  useReadingByItself(client, isConnected, changes, (why) => void read(why));

  const wanted = details?.picture;
  useEffect(() => {
    if (!client || !isConnected || wanted === undefined || picture?.id === wanted) return undefined;
    let isLeft = false;
    loadOwnerPicture(callOf(unwrapStepUpRawClient(client))).then((there) => {
      if (there && !isLeft) setPicture({ id: wanted, address: `data:${there.type};base64,${there.base64}` });
    }, () => { /* The first letter of the name stands there, and it is asked for again with the next connection */ });
    return () => { isLeft = true; };
  }, [client, isConnected, wanted, picture?.id]);

  const put = useStableCallback((next: OwnerDetails): void => {
    changed.current += 1;
    setDetails(next);
  });
  const readNow = useStableCallback((): void => { void read({ isByPerson: true }); });
  const reading = readings['owner'];
  const isOff = reading?.isOff === true;
  useLayoutEffect(() => {
    // One that was replaced stays until the new one is there
    showOwner({ details: isOff ? undefined : details, picture: isOff || wanted === undefined ? undefined : picture?.address, reading, put, load: readNow });
  }, [details, picture, wanted, reading, isOff]);
  useLayoutEffect(() => () => showOwner(undefined), []);
  return null;
}

export function OwnerStateSync(props: KeeperProps) {
  const store = useActiveClientStore();
  return store && <Keeper {...props} store={store} />;
}
