import { describe, expect, test } from 'bun:test';
import { parseProcNetTcpListeners, PreviewRegistry } from './index.ts';

describe('preview', () => {
  test('parses loopback TCP_LISTEN sockets and manages preview targets', () => {
    const sample = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345',
      '   1: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12346',
      '   2: 0100007F:1436 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 12347',
    ].join('\n');
    // 0x1435 = 5173, 0x0BB8 = 3000; state 01 is ESTABLISHED (ignored)
    expect(parseProcNetTcpListeners(sample)).toEqual([3000, 5173]);

    const reg = new PreviewRegistry();
    const t = reg.register({ url: 'http://127.0.0.1:5173', port: 5173, title: 'Vite dev' });
    expect(reg.list().length).toBe(1);
    reg.remove(t.id);
    expect(reg.list().length).toBe(0);
  });
});
