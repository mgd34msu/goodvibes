import { describe, expect, test } from 'bun:test';
import { parseCrossPlatformListeners, parseProcNetTcpListeners, PreviewRegistry } from './index.ts';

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
    expect(() => reg.register({ url: 'http://169.254.169.254:80/latest', port: 80, title: 'IMDS' })).toThrow(/metadata/i);
    expect(() => reg.register({ url: 'http://metadata.google.internal:80', port: 80, title: 'GCP' })).toThrow(/metadata/i);
    expect(() => reg.register({ url: 'http://user:pass@127.0.0.1:3000', port: 3000, title: 'Creds' })).toThrow(/credentials/i);
    expect(() => reg.register({ url: 'http://127.0.0.1:3000', port: 5173, title: 'Mismatch' })).toThrow(/does not match/i);
    expect(() => reg.register({ url: 'file:///etc/passwd', port: 80, title: 'File' })).toThrow(/http/i);

    // Cap enforcement
    reg.register({ url: 'http://127.0.0.1:3000', port: 3000, title: 'One' });
    reg.register({ url: 'http://127.0.0.1:3001', port: 3001, title: 'Two' });
    expect(() => reg.register({ url: 'http://127.0.0.1:3002', port: 3002, title: 'Three' })).toThrow(/Maximum preview targets/i);
  });

  test('scanLocalDevPortsAsync detects custom ports and evicts stale auto-detected targets', async () => {
    const reg = new PreviewRegistry();
    // Register a manual target that should NOT be evicted by port scan
    reg.register({ url: 'http://127.0.0.1:3000', port: 3000, title: 'Manual' });

    const proc1 = [
      'sl local rem st',
      '0: 0000000000000000FFFF00000100007F:1435 00000000000000000000000000000000:0000 0A', // 5173
      '1: 0100007F:270F 00000000:0000 0A', // 9999 (custom dev port)
    ].join('\n');

    const first = await reg.scanLocalDevPortsAsync([], 'proj-1', {
      procNetSources: [proc1],
      allowedPorts: [9999],
    });
    expect(first.map((t) => t.port).sort((a, b) => a - b)).toEqual([3000, 5173, 9999]);

    // Port 5173 stops listening -> auto-detected prev_port_5173 is evicted, manual :3000 remains
    const proc2 = [
      'sl local rem st',
      '1: 0100007F:270F 00000000:0000 0A', // only 9999 remains
    ].join('\n');
    const second = await reg.scanLocalDevPortsAsync([], 'proj-1', {
      procNetSources: [proc2],
      allowedPorts: [9999],
    });
    expect(second.map((t) => t.port).sort((a, b) => a - b)).toEqual([3000, 9999]);
  });
});
