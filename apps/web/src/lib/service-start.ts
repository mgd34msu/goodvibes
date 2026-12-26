import { useEffect, useRef, useState } from 'react';
import { getAppBasePath } from './desktop-bridge.ts';

const SOON_MS = 1_000;
const LATER_MS = 10_000;

interface ServiceAnswer {
  readonly isUp: boolean;
  /** Before it has started: what it does first, such as keeping a copy of the data before an update. */
  readonly doing?: string | undefined;
}

async function askService(signal: AbortSignal): Promise<ServiceAnswer> {
  try {
    const response = await fetch(`${getAppBasePath()}/health`, { cache: 'no-store', signal });
    if (response.status !== 503) return { isUp: response.ok };
    const { code, message } = await response.json() as { readonly code?: unknown; readonly message?: unknown };
    return { isUp: false, doing: code === 'STARTING' && typeof message === 'string' ? message : undefined };
  } catch {
    return { isUp: false };
  }
}

/** While the page waits for the service it came from: what that says it is doing. `onUp` is called when it has done it. */
export function useServiceStart(isWaiting: boolean, onUp: () => void): string | undefined {
  const [doing, setDoing] = useState<string>();
  const onUpNow = useRef(onUp);
  onUpNow.current = onUp;
  useEffect(() => {
    if (!isWaiting) return undefined;
    const over = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wasBusy = false;
    let pause = SOON_MS;
    const ask = async (): Promise<void> => {
      const answer = await askService(over.signal);
      if (over.signal.aborted) return;
      setDoing(answer.doing);
      if (wasBusy && answer.isUp) onUpNow.current();
      wasBusy = answer.doing !== undefined || (wasBusy && !answer.isUp);
      timer = setTimeout(() => void ask(), wasBusy ? SOON_MS : pause);
      pause = Math.min(LATER_MS, pause * 2);
    };
    // A page that is only loading has its connection sooner.
    timer = setTimeout(() => void ask(), SOON_MS);
    return () => {
      over.abort();
      clearTimeout(timer);
      setDoing(undefined);
    };
  }, [isWaiting]);
  return doing;
}
