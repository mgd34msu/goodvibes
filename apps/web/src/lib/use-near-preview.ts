/** Whether the browser can go to the dev servers of the connected computer itself. */
import { useEffect, useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { isLoopbackHostName } from './desktop-bridge.ts';
import { resolveDaemonBaseUrlForPreviewTunnel } from './preview-tunnel-client.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

const ANSWER_WITHIN_MS = 3_000;

/** An address of this computer can be the near end of a tunnel. Only a browser on the same computer gets to this port of it. */
async function isNear(client: GoodVibesClient): Promise<boolean> {
  const { port, word } = await unwrapStepUpRawClient(client).call<{ readonly port: number; readonly word: string }>('preview.here', {});
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/`, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(ANSWER_WITHIN_MS) });
    return await answer.text() === word;
  } catch {
    return false;
  }
}

function isAtOwnAddress(client: GoodVibesClient): boolean {
  const base = resolveDaemonBaseUrlForPreviewTunnel(client);
  return base !== null && isLoopbackHostName(new URL(base).hostname);
}

/** Undefined while that isn't known. Nobody is asked while `isWanted` is false. */
export function useNearPreview(client: GoodVibesClient, isWanted: boolean, isConnected: boolean): boolean | undefined {
  const [known, setKnown] = useState<{ readonly client: GoodVibesClient; readonly isNear: boolean }>();
  const mayBe = isAtOwnAddress(client);
  useEffect(() => {
    if (!isWanted || !isConnected || !mayBe) return;
    let isGone = false;
    // A computer that can't say it is not one behind a tunnel for sure.
    void isNear(client).catch(() => true).then((is) => { if (!isGone) setKnown({ client, isNear: is }); });
    return () => { isGone = true; };
  }, [client, isWanted, isConnected, mayBe]);
  return mayBe ? (known?.client === client ? known.isNear : undefined) : false;
}
