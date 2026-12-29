import { describe, expect, test } from 'bun:test';
import { createServer, connect, type Socket } from 'node:net';
import {
  DARWIN_SOCKET_FDINFO_SIZE,
  DARWIN_SOI_FAMILY_OFFSET,
  DARWIN_SOI_KIND_OFFSET,
  DARWIN_TCP_FADDR_OFFSET,
  DARWIN_TCP_FPORT_OFFSET,
  DARWIN_TCP_LADDR_OFFSET,
  DARWIN_TCP_LPORT_OFFSET,
  DARWIN_TCP_STATE_OFFSET,
  DARWIN_TCP_VFLAG_OFFSET,
  normalizeLoopbackAddress,
  ownLoopbackPeerSockets,
  parseDarwinSocketFdInfo,
  unsentTo,
} from './index.ts';

function isLoopbackPeerSameOwner(...asked: Parameters<typeof ownLoopbackPeerSockets>): boolean {
  return ownLoopbackPeerSockets(...asked).length > 0;
}

function toNetPort(port: number): number {
  return ((port & 0xff) << 8) | ((port >> 8) & 0xff);
}

describe('Cross-OS loopback peer-owner verifier', () => {
  test('normalizeLoopbackAddress accepts IPv4/IPv6/IPv4-mapped loopback and rejects non-loopback inputs', () => {
    expect(normalizeLoopbackAddress('127.0.0.1')).toEqual({ family: 'ipv4', canonical: '127.0.0.1' });
    expect(normalizeLoopbackAddress('127.0.0.54')).toEqual({ family: 'ipv4', canonical: '127.0.0.54' });
    expect(normalizeLoopbackAddress('::ffff:127.0.0.1')).toEqual({ family: 'ipv4', canonical: '127.0.0.1' });
    expect(normalizeLoopbackAddress('::1')).toEqual({ family: 'ipv6', canonical: '::1' });
    expect(normalizeLoopbackAddress('[::1]')).toEqual({ family: 'ipv6', canonical: '::1' });
    expect(normalizeLoopbackAddress('0:0:0:0:0:0:0:1')).toEqual({ family: 'ipv6', canonical: '::1' });

    expect(normalizeLoopbackAddress('192.168.1.10')).toBeNull();
    expect(normalizeLoopbackAddress('10.0.0.1')).toBeNull();
    expect(normalizeLoopbackAddress('0.0.0.0')).toBeNull();
    expect(normalizeLoopbackAddress('::')).toBeNull();
    expect(normalizeLoopbackAddress('fe80::1')).toBeNull();
    expect(normalizeLoopbackAddress('::1%lo0')).toBeNull();
    expect(normalizeLoopbackAddress('localhost')).toBeNull();
    expect(normalizeLoopbackAddress('')).toBeNull();
    expect(normalizeLoopbackAddress(undefined)).toBeNull();
  });

  test('Linux /proc/net/tcp and /proc/net/tcp6: same-owner match, foreign-owner deny, state check, and fail-closed on errors', () => {
    const remotePort = 51234; // 0xC822
    const boundPort = 18765;  // 0x494D
    const tcp4Fixture = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 0100007F:C822 0100007F:494D 01 00000000:00000000 00:00000000 00000000  1000        0 12345',
      '   1: 0100007F:C823 0100007F:494D 01 00000000:00000000 00:00000000 00000000  1001        0 12346',
      '   2: 0100007F:C824 0100007F:494D 06 00000000:00000000 00:00000000 00000000  1000        0 12347',
    ].join('\n');

    const tcp6Fixture = [
      '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
      '   0: 00000000000000000000000001000000:C825 00000000000000000000000001000000:494D 01 00000000:00000000 00:00000000 00000000  1000        0 22345',
      '   1: 0000000000000000FFFF00000100007F:C826 0000000000000000FFFF00000100007F:494D 01 00000000:00000000 00:00000000 00000000  1000        0 22346',
      '   2: 00000000000000000000000001000000:C827 00000000000000000000000001000000:494D 01 00000000:00000000 00:00000000 00000000     0        0 22347',
    ].join('\n');

    const readProcFile = (path: string): string | null => {
      if (path === '/proc/net/tcp') return tcp4Fixture;
      if (path === '/proc/net/tcp6') return tcp6Fixture;
      return null;
    };

    // IPv4 same-owner ESTABLISHED match
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', remotePort, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'LE',
        readProcFile,
      }),
    ).toBe(true);

    // IPv4-mapped IPv6 same-owner match via /proc/net/tcp6
    expect(
      isLoopbackPeerSameOwner('::ffff:127.0.0.1', 0xc826, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'LE',
        readProcFile,
      }),
    ).toBe(true);

    // The same row as a big-endian host writes it
    expect(
      isLoopbackPeerSameOwner('::ffff:127.0.0.1', 0xc826, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'BE',
        readProcFile: (path) => path === '/proc/net/tcp6'
          ? tcp6Fixture.replaceAll('0000000000000000FFFF00000100007F', '00000000000000000000FFFF7F000001')
          : null,
      }),
    ).toBe(true);

    // IPv6 ::1 same-owner match
    expect(
      isLoopbackPeerSameOwner('::1', 0xc825, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'LE',
        readProcFile,
      }),
    ).toBe(true);

    // Foreign UID (1001 vs 1000) -> DENY
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', 0xc823, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'LE',
        readProcFile,
      }),
    ).toBe(false);

    // Foreign UID on IPv6 (root uid 0 vs 1000) -> DENY
    expect(
      isLoopbackPeerSameOwner('::1', 0xc827, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'LE',
        readProcFile,
      }),
    ).toBe(false);

    // Non-ESTABLISHED state (06 = TIME_WAIT) -> DENY
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', 0xc824, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'LE',
        readProcFile,
      }),
    ).toBe(false);

    // Non-loopback address -> DENY before probing
    expect(
      isLoopbackPeerSameOwner('192.168.1.5', remotePort, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'LE',
        readProcFile,
      }),
    ).toBe(false);

    // Probe read throws -> fail-closed
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', remotePort, boundPort, {
        platform: 'linux',
        currentUid: 1000,
        byteOrder: 'LE',
        readProcFile: () => {
          throw new Error('EACCES: /proc/net/tcp unreadable');
        },
      }),
    ).toBe(false);
  });

  test('macOS darwinSocketProbe: same-owner match, foreign-owner deny, non-loopback deny, and fail-closed on probe error', () => {
    // Same-owner match
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', 55001, 4123, {
        platform: 'darwin',
        currentUid: 501,
        darwinSocketProbe: () => [
          {
            family: 'ipv4',
            localAddress: '127.0.0.1',
            localPort: 55001,
            remoteAddress: '127.0.0.1',
            remotePort: 4123,
            state: 'ESTABLISHED',
            ownerUid: 501,
            ownerPid: 1234,
          },
        ],
      }),
    ).toBe(true);

    // IPv6 ::1 same-owner match
    expect(
      isLoopbackPeerSameOwner('::1', 55002, 4123, {
        platform: 'darwin',
        currentUid: 501,
        darwinSocketProbe: () => [
          {
            family: 'ipv6',
            localAddress: '::1',
            localPort: 55002,
            remoteAddress: '::1',
            remotePort: 4123,
            state: 'ESTABLISHED',
            ownerUid: 501,
          },
        ],
      }),
    ).toBe(true);

    // Foreign UID (502 vs 501) -> DENY
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', 55001, 4123, {
        platform: 'darwin',
        currentUid: 501,
        darwinSocketProbe: () => [
          {
            family: 'ipv4',
            localAddress: '127.0.0.1',
            localPort: 55001,
            remoteAddress: '127.0.0.1',
            remotePort: 4123,
            state: 'ESTABLISHED',
            ownerUid: 502,
          },
        ],
      }),
    ).toBe(false);

    // Non-loopback -> DENY without invoking probe
    let probeCalled = false;
    expect(
      isLoopbackPeerSameOwner('10.0.0.9', 55001, 4123, {
        platform: 'darwin',
        currentUid: 501,
        darwinSocketProbe: () => {
          probeCalled = true;
          return [];
        },
      }),
    ).toBe(false);
    expect(probeCalled).toBe(false);

    // Probe returns null or throws -> fail-closed
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', 55001, 4123, {
        platform: 'darwin',
        currentUid: 501,
        darwinSocketProbe: () => null,
      }),
    ).toBe(false);
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', 55001, 4123, {
        platform: 'darwin',
        currentUid: 501,
        darwinSocketProbe: () => {
          throw new Error('libproc failure');
        },
      }),
    ).toBe(false);
  });

  test('unsupported platforms (including native win32 and freebsd) fail closed', () => {
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', 61001, 7777, {
        platform: 'win32',
      }),
    ).toBe(false);
    expect(
      isLoopbackPeerSameOwner('127.0.0.1', 61001, 7777, {
        platform: 'freebsd',
      }),
    ).toBe(false);
  });

  test('binary struct parser decodes macOS socket_fdinfo accurately', () => {
    // Verify exported XNU <sys/proc_info.h> 64-bit struct socket_fdinfo offsets explicitly
    // against independent hardcoded ABI constants (never tautologically against themselves).
    expect(DARWIN_SOCKET_FDINFO_SIZE).toBe(792);
    expect(DARWIN_SOI_FAMILY_OFFSET).toBe(184);
    expect(DARWIN_SOI_KIND_OFFSET).toBe(256);
    expect(DARWIN_TCP_FPORT_OFFSET).toBe(264);
    expect(DARWIN_TCP_LPORT_OFFSET).toBe(268);
    expect(DARWIN_TCP_VFLAG_OFFSET).toBe(288);
    expect(DARWIN_TCP_FADDR_OFFSET).toBe(296);
    expect(DARWIN_TCP_LADDR_OFFSET).toBe(312);
    expect(DARWIN_TCP_STATE_OFFSET).toBe(344);

    // 1a. macOS struct socket_fdinfo IPv4 ESTABLISHED constructed using raw literal XNU offsets
    const darwinBuf = new Uint8Array(792);
    const dView = new DataView(darwinBuf.buffer);
    dView.setInt32(184, 2, true);               // psi.soi_family = AF_INET
    dView.setInt32(256, 2, true);               // psi.soi_kind = SOCKINFO_TCP
    dView.setInt32(264, toNetPort(8080), true); // tcpsi_ini.insi_fport
    dView.setInt32(268, toNetPort(54321), true);// tcpsi_ini.insi_lport
    dView.setUint8(288, 1);                     // tcpsi_ini.insi_vflag = INI_IPV4
    darwinBuf.set([127, 0, 0, 1], 296 + 12);    // tcpsi_ini.insi_faddr.ina_46.i46a_addr4
    darwinBuf.set([127, 0, 0, 1], 312 + 12);    // tcpsi_ini.insi_laddr.ina_46.i46a_addr4
    dView.setInt32(344, 4, true);               // pri_tcp.tcpsi_state = TSI_S_ESTABLISHED

    expect(parseDarwinSocketFdInfo(darwinBuf, 501, 777)).toEqual({
      family: 'ipv4',
      localAddress: '127.0.0.1',
      localPort: 54321,
      remoteAddress: '127.0.0.1',
      remotePort: 8080,
      state: 'ESTABLISHED',
      ownerUid: 501,
      ownerPid: 777,
    });

    // 1b. macOS struct socket_fdinfo IPv6 ::1 ESTABLISHED constructed using raw literal XNU offsets
    const darwin6Buf = new Uint8Array(792);
    const d6View = new DataView(darwin6Buf.buffer);
    d6View.setInt32(184, 30, true);              // psi.soi_family = AF_INET6 (30 on Darwin)
    d6View.setInt32(256, 2, true);               // psi.soi_kind = SOCKINFO_TCP
    d6View.setInt32(264, toNetPort(8443), true); // tcpsi_ini.insi_fport
    d6View.setInt32(268, toNetPort(54322), true);// tcpsi_ini.insi_lport
    d6View.setUint8(288, 2);                     // tcpsi_ini.insi_vflag = INI_IPV6
    darwin6Buf[296 + 15] = 1;                    // insi_faddr = ::1
    darwin6Buf[312 + 15] = 1;                    // insi_laddr = ::1
    d6View.setInt32(344, 4, true);               // tcpsi_state = TSI_S_ESTABLISHED

    expect(parseDarwinSocketFdInfo(darwin6Buf, 501, 778)).toEqual({
      family: 'ipv6',
      localAddress: '::1',
      localPort: 54322,
      remoteAddress: '::1',
      remotePort: 8443,
      state: 'ESTABLISHED',
      ownerUid: 501,
      ownerPid: 778,
    });
  });

  test('live host loopback socket matches current process owner on Linux/macOS', async () => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral loopback server');
    }

    let clientSocket: Socket | undefined;
    let peer: Socket | undefined;
    try {
      const serverConnPromise = new Promise<Socket>((resolve) => {
        server.once('connection', resolve);
      });

      clientSocket = connect({ host: '127.0.0.1', port: addr.port });
      await new Promise<void>((resolve, reject) => {
        clientSocket!.once('connect', () => resolve());
        clientSocket!.once('error', reject);
      });

      peer = await serverConnPromise;
      expect(isLoopbackPeerSameOwner(peer.remoteAddress, peer.remotePort, addr.port)).toBe(true);
      // Wrong bound port must fail closed
      expect(isLoopbackPeerSameOwner(peer.remoteAddress, peer.remotePort, addr.port === 65535 ? 65534 : addr.port + 1)).toBe(false);

      // What the system still has to send, which only the system itself can tell. It gives the client as much as that has room
      // for, so something is left for sure only when the client doesn't read and that room is full
      clientSocket.pause();
      const unsent = unsentTo(peer.remoteAddress!, peer.remotePort!);
      expect(unsent()).toBe(0);
      peer.write(new Uint8Array(32 * 1024 * 1024));
      let left = unsent();
      while (left === 0) {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        left = unsent();
      }
      expect(left).toBeGreaterThan(0);
      peer.destroy();
      expect(unsentTo('127.0.0.1', addr.port === 65535 ? 65534 : addr.port + 1)()).toBeUndefined();
    } finally {
      // The server ends only when both are gone
      peer?.destroy();
      clientSocket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
