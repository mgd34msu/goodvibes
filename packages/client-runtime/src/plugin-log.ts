/** Showing what a plugin writes to its log: it is read at once, after each new line and after a lost connection. */
import { PLUGIN_LOGGED, pluginLogName, type PluginLog } from '@goodvibes/contracts';
import type { GoodVibesClient } from './client.ts';
import type { ProgramRpcCall } from './program-models.ts';

export interface PluginLogReader {
  readonly pluginId: string;
  /** Without it, it is a plugin's. */
  readonly kind?: string | undefined;
  readonly onLog: (log: PluginLog) => void;
  readonly onProblem: (message: string) => void;
  /** The log is not shown any more; it is not read again then. */
  readonly isGone?: (() => boolean) | undefined;
}

/** Hands over the log each time it goes on. Returns what ends that. */
export function followPluginLog(
  client: Pick<GoodVibesClient, 'getState' | 'subscribeEvents' | 'subscribeState'>,
  call: ProgramRpcCall,
  { pluginId, kind = 'plugin', onLog, onProblem, isGone }: PluginLogReader,
): () => void {
  const name = pluginLogName(pluginId, kind);
  let isOver = false;
  let isReading = false;
  let isOutdated = false;
  let wasConnected = client.getState().connection === 'connected';

  const isStillShown = (): boolean => {
    if (!isOver && isGone?.()) end();
    return !isOver;
  };
  const read = async (): Promise<void> => {
    if (isReading) {
      isOutdated = true;
      return;
    }
    isReading = true;
    do {
      isOutdated = false;
      try {
        const log = await call('plugins.logs', { id: pluginId, kind }) as PluginLog;
        if (isStillShown()) onLog(log);
      } catch (err) {
        if (isStillShown()) onProblem(err instanceof Error ? err.message : String(err));
      }
    } while (isOutdated && !isOver);
    isReading = false;
  };
  const dropEvents = client.subscribeEvents(({ event }) => {
    if (!isStillShown()) return;
    const { type, pluginId: writer } = event as { readonly type: string; readonly pluginId?: string };
    if (type === PLUGIN_LOGGED && writer === name) void read();
  });
  const dropState = client.subscribeState(({ connection }) => {
    const isConnected = connection === 'connected';
    if (isConnected && !wasConnected && isStillShown()) void read();
    wasConnected = isConnected;
  });
  function end(): void {
    isOver = true;
    dropEvents();
    dropState();
  }
  void read();
  return end;
}
