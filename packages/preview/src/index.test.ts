import { describe, expect, test } from 'bun:test';
import type { ModuleContext, PreviewTargetRecord, RiskClass, RpcMethodRegistration, SessionEvent } from '@goodvibes/contracts';
import {
  createPreviewModule, parseCrossPlatformListeners, parseProcNetTcpListenerDetails, parseProcNetTcpListeners, PreviewRegistry, type DetectedListener,
} from './index.ts';

describe('preview', () => {
  test('parses loopback IPv4, IPv6, and dual-stack ::ffff:127.0.0.1 TCP_LISTEN sockets', () => {
    const sampleV4 = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345',
      '   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12346',
      '   2: 0100007F:1436 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 12347',
    ].join('\n');
    // 0x1435 = 5173, 0x0BB8 = 3000; state 01 is ESTABLISHED (ignored)
    expect(parseProcNetTcpListeners(sampleV4)).toEqual([3000, 5173]);

    const sampleV6 = [
      '  sl  local_address                         remote_address                        st',
      // ::1 port 4173 (0x104D)
      '   0: 00000000000000000000000001000000:104D 00000000000000000000000000000000:0000 0A',
      // ::ffff:127.0.0.1 (LE) port 5174 (0x1436)
      '   1: 0000000000000000FFFF00000100007F:1436 00000000000000000000000000000000:0000 0A',
      // non-loopback public IPv6 (ignored)
      '   2: 20010DB8000000000000000000000001:1F90 00000000000000000000000000000000:0000 0A',
    ].join('\n');
    expect(parseProcNetTcpListeners(sampleV6)).toEqual([4173, 5174]);
  });

  test('parses cross-platform lsof and netstat LISTEN output', () => {
    const lsofOut = [
      'COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
      'bun     12345 user   11u  IPv4 0x1234      0t0  TCP 127.0.0.1:5173 (LISTEN)',
      'node    12346 user   12u  IPv6 0x1235      0t0  TCP [::1]:3000 (LISTEN)',
      'vite    12347 user   13u  IPv6 0x1236      0t0  TCP [::ffff:127.0.0.1]:4173 (LISTEN)',
      'curl    12348 user   14u  IPv4 0x1237      0t0  TCP 127.0.0.1:9999 (ESTABLISHED)',
    ].join('\n');
    expect(parseCrossPlatformListeners(lsofOut)).toEqual([3000, 4173, 5173]);

    const netstatOut = [
      '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       4200',
      '  TCP    [::]:8787              [::]:0                 LISTENING       4201',
    ].join('\r\n');
    expect(parseCrossPlatformListeners(netstatOut)).toEqual([8080, 8787]);
  });

  test('validates register() URLs, rejects metadata/credentials/port-mismatch, and enforces maxTargets cap', () => {
    const reg = new PreviewRegistry(undefined, { maxTargets: 2 });
    const t = reg.register({ url: 'http://127.0.0.1:5173', port: 5173, title: 'Vite dev' });
    expect(reg.list().length).toBe(1);
    reg.remove(t.id);
    expect(reg.list().length).toBe(0);

    // Cloud metadata hosts, embedded credentials, non-http, and port mismatches are rejected
    expect(() => reg.register({ url: 'http://169.254.169.254:80/latest', port: 80, title: 'IMDS' })).toThrow(/never connects/);
    expect(() => reg.register({ url: 'http://metadata.google.internal:80', port: 80, title: 'GCP' })).toThrow(/never connects/);
    expect(() => reg.register({ url: 'http://user:pass@127.0.0.1:3000', port: 3000, title: 'Creds' })).toThrow(/has a user name or password in it/);
    expect(() => reg.register({ url: 'http://127.0.0.1:3000', port: 5173, title: 'Mismatch' })).toThrow(/does not match/i);
    expect(() => reg.register({ url: 'file:///etc/passwd', port: 80, title: 'File' })).toThrow(/http/i);

    // Cap enforcement
    reg.register({ url: 'http://127.0.0.1:3000', port: 3000, title: 'One' });
    reg.register({ url: 'http://127.0.0.1:3001', port: 3001, title: 'Two' });
    expect(() => reg.register({ url: 'http://127.0.0.1:3002', port: 3002, title: 'Three' })).toThrow(/Maximum preview targets/i);
  });

  test('a dev server that has ended leaves the list, and a registered one says that it does not run', async () => {
    // Nothing listens at the port of a server that has ended.
    const ended = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
    const port = ended.port!;
    await ended.stop(true);

    const head = 'sl local rem st';
    const vite = '0: 0000000000000000FFFF00000100007F:1435 00000000000000000000000000000000:0000 0A'; // 5173
    const custom = '1: 0100007F:270F 00000000:0000 0A'; // 9999, no usual port of dev servers
    const registered = `2: 0100007F:${port.toString(16).padStart(4, '0')} 00000000:0000 0A`;
    let table = [head, vite, custom, registered];
    const reg = new PreviewRegistry(undefined, { readListeners: async () => parseProcNetTcpListenerDetails(table.join('\n')) });
    reg.register({ url: `http://127.0.0.1:${port}`, port, title: 'Registered' });

    const seen = async (): Promise<Record<number, boolean>> => (
      Object.fromEntries((await reg.scan({ projectId: 'proj-1', allowedPorts: [9999] })).map((t) => [t.port, t.alive]))
    );
    expect(await seen()).toEqual({ 5173: true, 9999: true, [port]: true });
    table = [head, custom];
    expect(await seen()).toEqual({ 9999: true, [port]: false });
    table = [head, vite, custom, registered];
    expect(await seen()).toEqual({ 5173: true, 9999: true, [port]: true });
  });
});

interface PreviewRpcRunner {
  readonly riskClass: RiskClass;
  readonly invoke: (rawParams?: unknown) => Promise<unknown>;
}

function mountPreviewModule(registry: PreviewRegistry): Map<string, PreviewRpcRunner> {
  const rpcs = new Map<string, PreviewRpcRunner>();
  const ctx: ModuleContext = {
    registerRpc: <TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) => {
      rpcs.set(reg.method, {
        riskClass: reg.riskClass,
        invoke: async (rawParams) => {
          const parsed = reg.inputSchema.parse(rawParams);
          return reg.handler(parsed);
        },
      });
    },
    publishEvent: (event: SessionEvent, sessionId?: string) => ({
      seq: 0,
      eventId: 'evt_test',
      ts: Date.now(),
      event,
      ...(sessionId ? { sessionId } : {}),
    }),
  };
  const nothing = async (): Promise<never> => { throw new Error('Nothing is opened here'); };
  const mod = createPreviewModule(registry, { open: nothing, openPlace: nothing, openHere: nothing });
  void mod.setup(ctx);
  return rpcs;
}

describe('createPreviewModule RPC surface', () => {
  test('preview.list, preview.register, and preview.remove handle full lifecycle, upsert, events, and validation', async () => {
    const emitted: SessionEvent[] = [];
    let listeners: readonly DetectedListener[] = [];
    const registry = new PreviewRegistry(
      (ev) => {
        emitted.push(ev);
      },
      {
        maxTargets: 2,
        isOwnPort: (port) => port === 4141,
        dnsLookupFn: async (hostname) => {
          if (hostname === 'localhost') return [{ address: '127.0.0.1' }];
          return [{ address: '127.0.0.1' }];
        },
        readListeners: async () => listeners,
      },
    );
    const rpcs = mountPreviewModule(registry);

    expect(rpcs.get('preview.list')?.riskClass).toBe('read');
    expect(rpcs.get('preview.register')?.riskClass).toBe('write');
    expect(rpcs.get('preview.remove')?.riskClass).toBe('write');
    expect(rpcs.get('preview.scan')?.riskClass).toBe('write');

    // 1. preview.list starts empty (accepts undefined or {})
    expect(await rpcs.get('preview.list')!.invoke(undefined)).toEqual({ targets: [] });
    expect(await rpcs.get('preview.list')!.invoke({})).toEqual({ targets: [] });

    // 2. preview.register registers IPv4 loopback, localhost (DNS-verified), and IPv6 loopback
    listeners = [{ host: '127.0.0.1', port: 3000 }, { host: '127.0.0.1', port: 5173 }];
    const reg1 = (await rpcs.get('preview.register')!.invoke({
      projectId: 'proj-alpha',
      url: 'http://127.0.0.1:5173/app',
      port: 5173,
      title: 'Web App',
    })) as PreviewTargetRecord;
    expect(reg1.id).toMatch(/^prev_/);
    expect(reg1.projectId).toBe('proj-alpha');
    expect(reg1.port).toBe(5173);
    expect(reg1.title).toBe('Web App');
    expect(reg1.alive).toBe(true);
    expect(emitted.length).toBe(1);

    // Upserting same host+port updates existing record in place without increasing count
    const reg1Updated = (await rpcs.get('preview.register')!.invoke({
      url: 'http://127.0.0.1:5173/dashboard',
      port: 5173,
      title: 'Web App Updated',
    })) as PreviewTargetRecord;
    expect(reg1Updated.id).toBe(reg1.id);
    expect(reg1Updated.title).toBe('Web App Updated');
    expect(reg1Updated.projectId).toBe('proj-alpha');

    const reg2 = (await rpcs.get('preview.register')!.invoke({
      url: 'http://localhost:3000',
      port: 3000,
      title: 'API Docs',
    })) as PreviewTargetRecord;
    expect(reg2.port).toBe(3000);
    expect(reg2.projectId).toBe('default');

    // preview.list reflects both active targets
    const listed = (await rpcs.get('preview.list')!.invoke({})) as { targets: PreviewTargetRecord[] };
    expect(listed.targets.map((t) => t.id).sort()).toEqual([reg1.id, reg2.id].sort());

    // Cap enforcement via preview.register
    await expect(
      rpcs.get('preview.register')!.invoke({
        url: 'http://[::1]:4173',
        port: 4173,
        title: 'Overflow',
      }),
    ).rejects.toThrow(/Maximum preview targets/i);

    // 3. preview.remove removes existing target and handles missing ID cleanly
    const removedMissing = (await rpcs.get('preview.remove')!.invoke({ id: 'prev_nonexistent' })) as {
      removed: boolean;
      targets: PreviewTargetRecord[];
    };
    expect(removedMissing.removed).toBe(false);
    expect(removedMissing.targets.length).toBe(2);

    const removedFirst = (await rpcs.get('preview.remove')!.invoke({ id: reg1.id })) as {
      removed: boolean;
      targets: PreviewTargetRecord[];
    };
    expect(removedFirst.removed).toBe(true);
    expect(removedFirst.targets.map((t) => t.id)).toEqual([reg2.id]);

    // After removing one slot, IPv6 loopback registration succeeds
    listeners = [{ host: '127.0.0.1', port: 3000 }, { host: '[::1]', port: 4173 }];
    const regV6 = (await rpcs.get('preview.register')!.invoke({
      url: 'http://[::1]:4173',
      port: 4173,
      title: 'IPv6 Preview',
    })) as PreviewTargetRecord;
    expect(regV6.port).toBe(4173);

    const afterList = (await rpcs.get('preview.list')!.invoke({})) as { targets: PreviewTargetRecord[] };
    expect(afterList.targets.map((t) => t.port).sort((a, b) => a - b)).toEqual([3000, 4173]);

    // 4. Schema & security validation errors
    await expect(rpcs.get('preview.remove')!.invoke({ id: '' })).rejects.toThrow();
    await expect(
      rpcs.get('preview.register')!.invoke({ url: 'not-a-url', port: 3000, title: 'Bad' }),
    ).rejects.toThrow();
    await expect(
      rpcs.get('preview.register')!.invoke({ url: 'http://127.0.0.1:4141', port: 4141, title: 'Self port' }),
    ).rejects.toThrow(/daemon's own port/i);
    await expect(
      rpcs.get('preview.register')!.invoke({ url: 'https://example.com:443', port: 443, title: 'Remote' }),
    ).rejects.toThrow(/local loopback host/i);
    await expect(
      rpcs.get('preview.register')!.invoke({ url: 'http://169.254.169.254:80', port: 80, title: 'IMDS' }),
    ).rejects.toThrow(/never connects/);
    await expect(
      rpcs.get('preview.register')!.invoke({ url: 'http://127.0.0.1:8080', port: 8081, title: 'Mismatch' }),
    ).rejects.toThrow(/does not match/i);
    await expect(
      rpcs.get('preview.register')!.invoke({ url: 'http://127.0.0.1:8080', port: 8080, title: '   ' }),
    ).rejects.toThrow();
    await expect(
      rpcs.get('preview.register')!.invoke({ url: 'http://127.0.0.1:8080', port: 0, title: 'Zero port' }),
    ).rejects.toThrow();
  });

  test('preview.register rejects DNS rebinding when localhost resolves to a non-loopback IP', async () => {
    const registry = new PreviewRegistry(undefined, {
      dnsLookupFn: async () => [{ address: '93.184.216.34' }],
      readListeners: async () => [],
    });
    const rpcs = mountPreviewModule(registry);
    await expect(
      rpcs.get('preview.register')!.invoke({
        url: 'http://localhost:5173',
        port: 5173,
        title: 'Rebound',
      }),
    ).rejects.toThrow(/non-loopback/i);
    expect(await rpcs.get('preview.list')!.invoke({})).toEqual({ targets: [] });
  });
});
