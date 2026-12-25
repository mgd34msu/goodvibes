/**
 * For the tests: the driver and the model probe, with every stand-in refusing what Muse refuses,
 * which is a command before `initialized` and a command without `commandId`.
 */

import { probeMuseModels as probeModels } from './capabilities.ts';
import { MuseAgentDriver, type MuseDriverOptions } from './index.ts';

function strict<T extends { readonly stdin?: unknown }>(proc: T): T {
  const stdin = proc.stdin as { write(data: string | Uint8Array): unknown } | undefined;
  if (!stdin) return proc;
  let initialized = false;
  const check = (line: string): void => {
    const msg = JSON.parse(line) as { id?: unknown; method?: unknown; params?: { commandId?: unknown } };
    if (msg.method === 'initialized' && msg.id === undefined) {
      initialized = true;
      return;
    }
    if (typeof msg.method !== 'string' || msg.id === undefined || msg.method === 'initialize') return;
    if (!initialized) throw new Error(`Muse refused "${msg.method}" before initialized`);
    if (msg.method !== 'model/list' && typeof msg.params?.commandId !== 'string') {
      throw new Error(`Muse refused "${msg.method}" without commandId`);
    }
  };
  return {
    ...proc,
    stdin: {
      ...stdin,
      write(data: string | Uint8Array) {
        const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
        for (const line of text.split('\n')) if (line.trim()) check(line);
        return stdin.write(data);
      },
    },
  };
}

export class StrictMuseDriver extends MuseAgentDriver {
  constructor(options: MuseDriverOptions = {}) {
    const spawn = options.spawnImpl;
    super(spawn ? { ...options, spawnImpl: (cmd, opts) => strict(spawn(cmd, opts)) } : options);
  }
}

export const strictProbeMuseModels: typeof probeModels = (options) => {
  const spawn = options?.spawnImpl;
  return probeModels(spawn ? { ...options, spawnImpl: (cmd, opts) => strict(spawn(cmd, opts)) } : options);
};
