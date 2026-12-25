import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { extractReleaseArchive } from './archive-extract.ts';
import { DaemonAutoUpdater } from './auto-updater.ts';

function encodeTarEntry(name: string, content: Uint8Array, isDir = false): Uint8Array {
  const header = new Uint8Array(512);
  const enc = new TextEncoder();
  const nameBytes = enc.encode(name);
  header.set(nameBytes.subarray(0, 100), 0);
  const writeOctal = (offset: number, width: number, val: number): void => {
    const str = val.toString(8).padStart(width - 1, '0');
    header.set(enc.encode(str), offset);
    header[offset + width - 1] = 0;
  };
  writeOctal(100, 8, isDir ? 0o755 : 0o644);
  writeOctal(108, 8, 0);
  writeOctal(116, 8, 0);
  writeOctal(124, 12, isDir ? 0 : content.byteLength);
  writeOctal(136, 12, Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156);
  header[156] = isDir ? '5'.charCodeAt(0) : '0'.charCodeAt(0);
  header.set(enc.encode('ustar\0'), 257);
  header.set(enc.encode('00'), 263);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  const chk = sum.toString(8).padStart(6, '0');
  header.set(enc.encode(chk), 148);
  header[154] = 0;
  header[155] = 0x20;
  if (isDir || content.byteLength === 0) return header;
  const paddedLen = Math.ceil(content.byteLength / 512) * 512;
  const out = new Uint8Array(512 + paddedLen);
  out.set(header, 0);
  out.set(content, 512);
  return out;
}

function buildReleaseTarGz(entries: ReadonlyArray<{ readonly name: string; readonly body?: string; readonly isDir?: boolean }>): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    parts.push(encodeTarEntry(e.name, e.isDir ? new Uint8Array(0) : enc.encode(e.body ?? ''), e.isDir === true));
  }
  parts.push(new Uint8Array(1024));
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const tar = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    tar.set(p, offset);
    offset += p.byteLength;
  }
  const gz = gzipSync(tar);
  const copy = new Uint8Array(new ArrayBuffer(gz.byteLength));
  copy.set(gz);
  return copy;
}

describe('DaemonAutoUpdater atomic sdk/ swap alongside web-dist/', () => {
  test('extractReleaseArchive accepts sdk/** and DaemonAutoUpdater installs and atomically swaps sdk/ with rollback backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-updater-sdk-'));
    const binDir = join(dir, 'runtime');
    mkdirSync(binDir, { recursive: true });
    const daemonBin = join(binDir, 'goodvibes-daemon');
    writeFileSync(daemonBin, 'daemon-4.2.4', 'utf8');
    mkdirSync(join(binDir, 'web-dist'), { recursive: true });
    writeFileSync(join(binDir, 'web-dist', 'index.html'), '<html>4.2.4</html>', 'utf8');

    try {
      // 1. Upgrade from 4.2.4 (no prior sdk/ folder) -> 4.2.5 (includes sdk/)
      const archive425 = buildReleaseTarGz([
        { name: 'goodvibes-daemon', body: '#!/bin/sh\necho goodvibes-daemon 4.2.5\n' },
        { name: 'goodvibes', body: '#!/bin/sh\necho goodvibes 4.2.5\n' },
        { name: 'web-dist/', isDir: true },
        { name: 'web-dist/index.html', body: '<html>4.2.5</html>' },
        { name: 'sdk/', isDir: true },
        { name: 'sdk/dist/', isDir: true },
        { name: 'sdk/package.json', body: '{"name":"@goodvibes/plugin-sdk","version":"4.2.5"}' },
        { name: 'sdk/dist/index.d.ts', body: 'export const SDK_VER = "4.2.5";' },
        { name: 'sdk/dist/index.js', body: 'export const SDK_VER = "4.2.5";' },
      ]);
      const extracted425 = extractReleaseArchive(archive425, { format: 'tar.gz', platform: 'posix' });
      expect(extracted425.sdkFiles.size).toBe(3);

      const sha425 = createHash('sha256').update(archive425).digest('hex');
      const updater1 = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.2.4',
        binaryPath: daemonBin,
        assetName: 'goodvibes-v4-linux-x64.tar.gz',
        releasesLatestUrl: 'https://releases.example.test/latest',
        isIdle: () => true,
        requestRestart: () => ({ ok: true }),
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/latest')) {
            return Response.json({
              version: '4.2.5',
              assetUrl: 'https://releases.example.test/goodvibes-v4-linux-x64.tar.gz',
              sha256: sha425,
            });
          }
          return new Response(archive425, { status: 200 });
        },
      });
      const res1 = await updater1.checkNow();
      expect(res1).toMatchObject({ status: 'updated', fromVersion: '4.2.4', toVersion: '4.2.5' });
      expect(readFileSync(join(binDir, 'sdk', 'dist', 'index.d.ts'), 'utf8')).toContain('4.2.5');
      expect(readFileSync(join(binDir, 'web-dist', 'index.html'), 'utf8')).toContain('4.2.5');
      expect(existsSync(join(binDir, 'sdk.previous'))).toBe(false);

      // 2. Upgrade from 4.2.5 -> 4.4.0 replaces existing sdk/ atomically and preserves sdk.previous
      const archive426 = buildReleaseTarGz([
        { name: 'goodvibes-daemon', body: '#!/bin/sh\necho goodvibes-daemon 4.4.0\n' },
        { name: 'web-dist/', isDir: true },
        { name: 'web-dist/index.html', body: '<html>4.4.0</html>' },
        { name: 'sdk/', isDir: true },
        { name: 'sdk/dist/', isDir: true },
        { name: 'sdk/package.json', body: '{"name":"@goodvibes/plugin-sdk","version":"4.4.0"}' },
        { name: 'sdk/dist/index.d.ts', body: 'export const SDK_VER = "4.4.0";' },
      ]);
      const sha426 = createHash('sha256').update(archive426).digest('hex');
      const updater2 = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.2.5',
        binaryPath: daemonBin,
        assetName: 'goodvibes-v4-linux-x64.tar.gz',
        releasesLatestUrl: 'https://releases.example.test/latest',
        isIdle: () => true,
        requestRestart: () => ({ ok: true }),
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/latest')) {
            return Response.json({
              version: '4.4.0',
              assetUrl: 'https://releases.example.test/goodvibes-v4-linux-x64.tar.gz',
              sha256: sha426,
            });
          }
          return new Response(archive426, { status: 200 });
        },
      });
      const res2 = await updater2.checkNow();
      expect(res2).toMatchObject({ status: 'updated', fromVersion: '4.2.5', toVersion: '4.4.0' });
      expect(readFileSync(join(binDir, 'sdk', 'dist', 'index.d.ts'), 'utf8')).toContain('4.4.0');
      expect(readFileSync(join(binDir, 'sdk.previous', 'dist', 'index.d.ts'), 'utf8')).toContain('4.2.5');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
