// Proves: The host-side sandbox egress proxy enforces domain allowlists, blocks SSRF/private IPs via pinned DNS, and injects secrets strictly on the host without leaking them across domains or into the sandbox.
// Red when: Unlisted domains, IP literals, private/metadata DNS targets, or non-allowlisted ports succeed through the proxy, or host-injected credentials leak to mismatched domains, redirects, or sandboxed child env.
// Proves: Linux bubblewrap and macOS Seatbelt wire the egress proxy without opening direct host network, and read-only third-party turns never attach an egress proxy.
// Red when: Bubblewrap drops --unshare-net for egressDomains, Seatbelt omits the localhost proxy port rule, or read-only turns expose owner egress domains or secrets.

import { describe, expect, test } from 'bun:test';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isBlockedIpAddress,
  isValidEgressDomainPattern,
  isValidSecretInjectionRule,
  matchesEgressDomain,
  parseSecretInjectionRule,
  resolveHostPython3Path,
  SANDBOX_EGRESS_BRIDGE_PATH,
  startSandboxEgressProxy,
} from '../platform/src/platform/tools/exec/egress-proxy.js';
import {
  buildBwrapArgv,
  buildSeatbeltProfile,
  probeSandboxHost,
  detectSandboxAvailability,
  resolveExecSandboxPlan,
} from '../platform/src/platform/tools/exec/sandbox.js';

async function startLoopbackEchoServer(): Promise<{
  readonly port: number;
  readonly requests: Array<{ readonly url: string; readonly host: string; readonly auth: string | undefined; readonly extra: string | undefined }>;
  close(): Promise<void>;
}> {
  const requests: Array<{ readonly url: string; readonly host: string; readonly auth: string | undefined; readonly extra: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    const auth = typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : undefined;
    const extra = typeof req.headers['x-api-token'] === 'string' ? req.headers['x-api-token'] : undefined;
    requests.push({ url: req.url ?? '/', host: String(req.headers['host'] ?? ''), auth, extra });
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://evil.example/steal' });
      res.end('redirecting');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, host: req.headers['host'], auth, extra }));
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
  return {
    port: addr.port,
    requests,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

async function rawHttpViaTcp(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolveResponse, rejectResponse) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    sock.on('data', (chunk) => chunks.push(chunk));
    sock.on('end', () => resolveResponse(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', rejectResponse);
  });
}

describe('sandbox host-side egress proxy and secret injection', () => {
  test('validates domain patterns, secret injection rules, and private/SSRF IP ranges', () => {
    expect(isValidEgressDomainPattern('api.github.com')).toBe(true);
    expect(isValidEgressDomainPattern('*.npmjs.org')).toBe(true);
    // Reject wildcards, IP literals, localhost, private suffixes, schemes, ports
    for (const bad of ['*', '.*', 'com', 'localhost', 'foo.localhost', 'db.internal', 'box.local', '127.0.0.1', '169.254.169.254', '[::1]', 'https://api.github.com', 'api.github.com:443']) {
      expect(isValidEgressDomainPattern(bad)).toBe(false);
    }

    expect(matchesEgressDomain('api.github.com', ['api.github.com'])).toBe(true);
    expect(matchesEgressDomain('sub.npmjs.org', ['*.npmjs.org'])).toBe(true);
    expect(matchesEgressDomain('npmjs.org', ['*.npmjs.org'])).toBe(false);
    expect(matchesEgressDomain('evil-npmjs.org', ['*.npmjs.org'])).toBe(false);
    expect(matchesEgressDomain('127.0.0.1', ['api.github.com'])).toBe(false);

    expect(isValidSecretInjectionRule('api.github.com|Authorization|Bearer |goodvibes://secrets/gh_tok')).toBe(true);
    expect(isValidSecretInjectionRule('api.example.com|X-Api-Token|my_key')).toBe(true);
    // Reject forbidden headers, bare wildcards, CRLF prefixes, missing key
    for (const bad of ['*|Authorization|k', 'api.github.com|Host|k', 'api.github.com|Proxy-Authorization|k', 'api.github.com|Authorization|Bearer \r\nEvil: 1|k', 'api.github.com|Authorization|']) {
      expect(isValidSecretInjectionRule(bad)).toBe(false);
    }

    // SSRF IP blocklist (IPv4, IPv6, IPv4-mapped/compatible IPv6, NAT64 well-known & local-use, 6to4, doc, cloud metadata, CGNAT)
    for (const blocked of [
      '127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
      '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::127.0.0.1',
      '64:ff9b::169.254.169.254', '64:ff9b:1::169.254.169.254', '2002:7f00:0001::1', '2001:db8::1',
    ]) {
      expect(isBlockedIpAddress(blocked)).toBe(true);
    }
    expect(isBlockedIpAddress('1.1.1.1')).toBe(false);
    expect(isBlockedIpAddress('2606:4700:4700::1111')).toBe(false);
  });

  test('enforces domain allowlist, blocks SSRF DNS targets, injects host secrets only on matched domains, and never follows redirects', async () => {
    const upstream = await startLoopbackEchoServer();
    const secretValue = ['gv-test', 'host-only', 'secret-value'].join('-');
    const rule = parseSecretInjectionRule('api.allowed.example|Authorization|Bearer |goodvibes://secrets/api_tok')!;
    const proxy = await startSandboxEgressProxy({
      allowedDomains: ['api.allowed.example', 'other.allowed.example', 'ssrf.allowed.example'],
      secretInjections: [rule],
      resolveSecret: async (key) => (key === 'api_tok' ? secretValue : null),
      listenMode: 'tcp',
      allowedPorts: [upstream.port, 443],
      allowLoopbackTargetsForTest: true,
      dnsLookup: async (hostname) => {
        if (hostname === 'ssrf.allowed.example') {
          // Dual-record DNS with one public + one cloud metadata IP must still be blocked
          return [
            { address: '1.1.1.1', family: 4 },
            { address: '169.254.169.254', family: 4 },
          ];
        }
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    try {
      expect(proxy.authToken).toBeTruthy();
      const proxyAuth = `Proxy-Authorization: Basic ${Buffer.from(`gv:${proxy.authToken!}`).toString('base64')}\r\n`;

      // 0. Unauthenticated TCP proxy request is refused with 407
      const unauth = await rawHttpViaTcp(
        proxy.port!,
        `GET http://api.allowed.example:${upstream.port}/v1/me HTTP/1.1\r\nHost: api.allowed.example:${upstream.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(unauth).toContain('407');

      // 0b. TRACE method is refused with 405 before secret injection or upstream dispatch
      const traceResp = await rawHttpViaTcp(
        proxy.port!,
        `TRACE http://api.allowed.example:${upstream.port}/v1/me HTTP/1.1\r\nHost: api.allowed.example:${upstream.port}\r\n${proxyAuth}Connection: close\r\n\r\n`,
      );
      expect(traceResp).toContain('405');

      // 1. Unlisted domain is denied (403)
      const deniedDomain = await rawHttpViaTcp(
        proxy.port!,
        `GET http://blocked.example:${upstream.port}/hello HTTP/1.1\r\nHost: blocked.example:${upstream.port}\r\n${proxyAuth}Connection: close\r\n\r\n`,
      );
      expect(deniedDomain).toContain('403');

      // 2. Non-allowlisted port is denied (403)
      const deniedPort = await rawHttpViaTcp(
        proxy.port!,
        `CONNECT api.allowed.example:22 HTTP/1.1\r\nHost: api.allowed.example:22\r\n${proxyAuth}\r\n`,
      );
      expect(deniedPort).toContain('403');

      // 3. SSRF DNS target resolving to metadata IP is denied (403)
      const deniedSsrf = await rawHttpViaTcp(
        proxy.port!,
        `GET http://ssrf.allowed.example:${upstream.port}/latest/meta-data HTTP/1.1\r\nHost: ssrf.allowed.example:${upstream.port}\r\n${proxyAuth}Connection: close\r\n\r\n`,
      );
      expect(deniedSsrf).toContain('403');

      // 4. Matched domain gets host-injected Authorization (overwriting any spoofed client Authorization)
      const matched = await rawHttpViaTcp(
        proxy.port!,
        `GET http://api.allowed.example:${upstream.port}/v1/me HTTP/1.1\r\nHost: api.allowed.example:${upstream.port}\r\n${proxyAuth}Authorization: Bearer spoofed\r\nConnection: close\r\n\r\n`,
      );
      expect(matched).toContain('200 OK');
      expect(upstream.requests.at(-1)?.auth).toBe(`Bearer ${secretValue}`);

      // 5. Other allowlisted domain NEVER receives api.allowed.example's secret
      const other = await rawHttpViaTcp(
        proxy.port!,
        `GET http://other.allowed.example:${upstream.port}/v1/public HTTP/1.1\r\nHost: other.allowed.example:${upstream.port}\r\n${proxyAuth}Connection: close\r\n\r\n`,
      );
      expect(other).toContain('200 OK');
      expect(upstream.requests.at(-1)?.auth).toBeUndefined();

      // 6. 302 Redirect is returned raw to client (proxy never follows cross-domain redirect)
      const redirect = await rawHttpViaTcp(
        proxy.port!,
        `GET http://api.allowed.example:${upstream.port}/redirect HTTP/1.1\r\nHost: api.allowed.example:${upstream.port}\r\n${proxyAuth}Connection: close\r\n\r\n`,
      );
      expect(redirect).toContain('302');
      expect(redirect).toContain('Location: http://evil.example/steal');

      // 7. CONNECT tunnel succeeds for allowlisted domain+port
      const connectResp = await new Promise<string>((resolveConn, rejectConn) => {
        const sock = net.connect({ host: '127.0.0.1', port: proxy.port! }, () => {
          sock.write(`CONNECT api.allowed.example:${upstream.port} HTTP/1.1\r\nHost: api.allowed.example:${upstream.port}\r\n${proxyAuth}\r\n`);
        });
        let buf = '';
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('\r\n\r\n')) {
            sock.destroy();
            resolveConn(buf);
          }
        });
        sock.on('error', rejectConn);
      });
      expect(connectResp).toContain('200 Connection Established');

      // 8. Cleartext HTTP secret injection is refused (403) in production mode (allowLoopbackTargetsForTest: false)
      const tlsStrictProxy = await startSandboxEgressProxy({
        allowedDomains: ['api.allowed.example'],
        secretInjections: [rule],
        resolveSecret: async (key) => (key === 'api_tok' ? secretValue : null),
        listenMode: 'tcp',
        allowedPorts: [80, 443],
        dnsLookup: async () => [{ address: '1.1.1.1', family: 4 }],
      });
      try {
        const strictAuth = `Proxy-Authorization: Basic ${Buffer.from(`gv:${tlsStrictProxy.authToken!}`).toString('base64')}\r\n`;
        const cleartextRefused = await rawHttpViaTcp(
          tlsStrictProxy.port!,
          `GET http://api.allowed.example:80/v1/me HTTP/1.1\r\nHost: api.allowed.example:80\r\n${strictAuth}Connection: close\r\n\r\n`,
        );
        expect(cleartextRefused).toContain('403');
      } finally {
        await tlsStrictProxy.close();
      }
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  test('wires Seatbelt localhost proxy port, blocks egress proxy on read-only turns, and bridges real bwrap --unshare-net', async () => {
    // 1. macOS Seatbelt SBPL allows ONLY localhost:<port> after (deny network*)
    const sbpl = buildSeatbeltProfile({
      workspaceDir: '/tmp/ws',
      writableExtras: [],
      networkEnabled: false,
      egressProxyPort: 43210,
    });
    const denyIdx = sbpl.indexOf('(deny network*)');
    const allowIdx = sbpl.indexOf('(allow network-outbound (remote tcp "localhost:43210"))');
    expect(denyIdx).toBeGreaterThan(-1);
    expect(allowIdx).toBeGreaterThan(denyIdx);

    // 2. readOnly=true turns NEVER expose an egress proxy even if supplied
    const readOnlyPlan = resolveExecSandboxPlan({
      config: { enabled: true, egressAllowlist: [], egressDomains: ['api.github.com'], workspaceWritable: [] },
      availability: { available: true, backend: 'seatbelt', seatbeltPath: '/usr/bin/sandbox-exec', reason: 'ok', networkIsolationGuaranteed: true },
      featureEnabled: true,
      command: 'curl https://api.github.com',
      workspaceDir: '/tmp/ws',
      cwd: '/tmp/ws',
      needs: { needsNetwork: false, needsPrivilege: false },
      readOnly: true,
      egressProxy: {
        mode: 'tcp',
        port: 43210,
        allowedDomains: ['api.github.com'],
        injectionTargets: ['api.github.com:Authorization'],
        bridgeArgv: [],
        close: async () => {},
      },
    });
    expect(readOnlyPlan.egressProxy).toBeUndefined();
    expect(readOnlyPlan.argvPrefix.join(' ')).not.toContain('43210');

    // 3. Real Linux bwrap --unshare-net + read-only Unix socket + bridge.py end-to-end containment proof
    const avail = detectSandboxAvailability(probeSandboxHost());
    const python3 = resolveHostPython3Path();
    if (avail.available && avail.backend === 'bubblewrap' && avail.bwrapPath && python3 && (python3.startsWith('/usr/') || python3.startsWith('/bin/'))) {
      const upstream = await startLoopbackEchoServer();
      const ws = mkdtempSync(join(tmpdir(), 'gv-bwrap-egress-ws-'));
      const hostSecret = ['bwrap', 'host', 'only', 'cred'].join('-');
      const proxy = await startSandboxEgressProxy({
        allowedDomains: ['api.allowed.example'],
        secretInjections: [parseSecretInjectionRule('api.allowed.example|Authorization|Bearer |bwrap_tok')!],
        resolveSecret: async (k) => (k === 'bwrap_tok' ? hostSecret : null),
        listenMode: 'unix',
        allowedPorts: [upstream.port],
        allowLoopbackTargetsForTest: true,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      });
      try {
        const bwrapArgv = buildBwrapArgv({
          bwrapPath: avail.bwrapPath,
          workspaceDir: ws,
          cwd: ws,
          writableExtras: [],
          networkEnabled: false,
          egressSocketDir: proxy.socketDir,
        });
        expect(bwrapArgv).toContain('--unshare-net');
        expect(bwrapArgv).toContain('--ro-bind');
        expect(bwrapArgv).toContain('/nix/store');
        expect(bwrapArgv).not.toContain('/nix');
        expect(bwrapArgv).not.toContain('/nix/var');

        // Run python inside bwrap --unshare-net via bridge.py:
        // (a) direct TCP to host upstream port fails (network isolated)
        // (b) proxied request to blocked.example returns 403
        // (c) proxied request to api.allowed.example returns 200 with host-injected Authorization
        // (d) hostSecret is NOT in sandbox env
        const probePy = `
import json, os, socket, urllib.request, urllib.error
assert "${hostSecret}" not in json.dumps(dict(os.environ)), "secret leaked into sandbox env"
direct_blocked = False
try:
    s = socket.create_connection(("127.0.0.1", ${upstream.port}), timeout=1)
    s.close()
except OSError:
    direct_blocked = True
assert direct_blocked, "direct loopback connection bypassed --unshare-net"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": os.environ["HTTP_PROXY"]}))
blocked_status = None
try:
    opener.open("http://blocked.example:${upstream.port}/nope", timeout=3)
except urllib.error.HTTPError as e:
    blocked_status = e.code
assert blocked_status == 403, f"expected 403 for unlisted domain, got {blocked_status}"
with opener.open("http://api.allowed.example:${upstream.port}/ok", timeout=3) as resp:
    body = json.loads(resp.read().decode())
print(json.dumps({"direct_blocked": direct_blocked, "blocked_status": blocked_status, "ok_url": body["url"]}))
`;
        const proc = Bun.spawn(
          [...bwrapArgv, python3, SANDBOX_EGRESS_BRIDGE_PATH, '--', python3, '-c', probePy],
          { stdout: 'pipe', stderr: 'pipe' },
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(code, `bwrap stderr: ${stderr}`).toBe(0);
        const parsed = JSON.parse(stdout.trim()) as { direct_blocked: boolean; blocked_status: number; ok_url: string };
        expect(parsed.direct_blocked).toBe(true);
        expect(parsed.blocked_status).toBe(403);
        expect(parsed.ok_url).toBe('/ok');
        expect(upstream.requests.at(-1)?.auth).toBe(`Bearer ${hostSecret}`);
      } finally {
        await proxy.close();
        await upstream.close();
        rmSync(ws, { recursive: true, force: true });
      }
    }
  });
});
