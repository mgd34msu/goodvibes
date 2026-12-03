// Proves: Inline renderer sanitizes blocked terminal hijack sequences and resolves IME hardware cursor markers accurately.
// Red when: OSC title/clipboard/notification escapes survive sanitization or hardware cursor coordinates drift from the cursor marker.
// Proves: GitHub Copilot device-code OAuth and OpenRouter key-scoped user models work cleanly over HTTP without ToS-unsafe consumer scraping.
// Red when: Copilot device flow fails to poll an issued token or OpenRouter /models/user fails to fall back and cache offline.
// Proves: SSH remote tool shim enforces the local permission gate before any frame leaves the host and parses SSH/Tailscale discovery cleanly.
// Red when: A denied tool call dispatches a frame to the remote transport or SSH/Tailscale host discovery drops valid entries.
// Proves: macOS Seatbelt sandbox backend builds strict default-deny profiles with workspace-only writes and optional network denial.
// Red when: Darwin host probes ignore sandbox-exec, allow writes outside the workspace, or leak network access when disabled.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CURSOR_MARKER,
  extractCursorMarkerPosition,
  InlineViewportRenderer,
  placeHardwareCursor,
  sanitizeTerminalOutput,
} from '../terminal-shell/src/renderer/inline-renderer.js';
import {
  normalizeGitHubDomain,
  pollCopilotDeviceToken,
  startCopilotDeviceFlow,
} from '../platform/src/platform/providers/github-copilot-device-auth.js';
import { fetchOpenRouterUserModelIds } from '../platform/src/platform/providers/openrouter-user-models.js';
import {
  createSshRemoteToolClient,
  discoverRemoteNodes,
  parseSshConfigHosts,
  parseTailscaleStatusJson,
} from '../platform/src/platform/runtime/remote/ssh-tool-shim.js';
import {
  buildSeatbeltArgv,
  buildSeatbeltProfile,
  detectSandboxAvailability,
  resolveExecSandboxPlan,
} from '../platform/src/platform/tools/exec/sandbox.js';
import { auditLifecycleAllowlist } from '../scripts/security-audit.js';
import { parseGoodVibesCli } from '../terminal-shell/src/cli-parser.js';

describe('Wave 3: inline TUI, ToS-clean auth, SSH shim, macOS Seatbelt, and supply-chain checks', () => {
  test('inline renderer strips blocked OSC hijack sequences, tracks IME cursor marker, and CLI --inline/--accessible imply main-screen mode', () => {
    const dirty = `\x1b]0;Evil Title\x07\x1b]52;c;c2VjcmV0\x07\x1b]9;Fake Alert\x07\x1b[32mhello\x1b[0m ${CURSOR_MARKER}world`;
    const clean = sanitizeTerminalOutput(dirty, { preserveCursorMarker: true });
    expect(clean).not.toContain('Evil Title');
    expect(clean).not.toContain('c2VjcmV0');
    expect(clean).not.toContain('Fake Alert');
    expect(clean).toContain('\x1b[32mhello\x1b[0m');
    expect(clean).toContain(CURSOR_MARKER);

    const extracted = extractCursorMarkerPosition(['prompt> ', `> abc${CURSOR_MARKER}def`]);
    expect(extracted.cursor).toEqual({ x: 5, y: 1 });
    expect(extracted.lines[1]).toBe('> abcdef');
    expect(placeHardwareCursor(1, 5)).toBe('\x1b[2;6H\x1b[?25h');

    const chunks: string[] = [];
    const renderer = new InlineViewportRenderer({ write: (s: string) => { chunks.push(s); return true; } });
    renderer.commitLines(['completed line']);
    const cursor = renderer.renderInline([`> hi${CURSOR_MARKER}`]);
    expect(renderer.committedLineCount).toBe(1);
    expect(cursor).toEqual({ x: 4, y: 0 });
    expect(chunks.join('')).toContain('completed line');

    const parsedInline = parseGoodVibesCli(['--inline'], 'goodvibes');
    expect(parsedInline.flags.inline).toBe(true);
    expect(parsedInline.flags.noAltScreen).toBe(true);

    const parsedAccessible = parseGoodVibesCli(['--accessible'], 'goodvibes');
    expect(parsedAccessible.flags.accessible).toBe(true);
    expect(parsedAccessible.flags.inline).toBe(true);
    expect(parsedAccessible.flags.noAltScreen).toBe(true);
  });

  test('GitHub Copilot device-code flow polls issued tokens and OpenRouter /models/user caches and falls back cleanly', async () => {
    expect(normalizeGitHubDomain('https://company.ghe.com/path')).toBe('company.ghe.com');
    const issuedToken = ['copilot', 'demo', 'token', 'value'].join('-');
    let pollCount = 0;

    const fakeFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/login/device/code')) {
        return new Response(JSON.stringify({
          device_code: 'dev-code-123',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/login/oauth/access_token')) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 200 });
        }
        return new Response(JSON.stringify({
          access_token: issuedToken,
          token_type: 'bearer',
          scope: 'read:user',
        }), { status: 200 });
      }
      if (url.endsWith('/models/user')) {
        return new Response(JSON.stringify({ data: [{ id: 'anthropic/claude-sonnet-4' }, { id: 'openai/gpt-5' }] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const challenge = await startCopilotDeviceFlow({ fetchImpl: fakeFetch });
    expect(challenge.userCode).toBe('ABCD-1234');
    const token = await pollCopilotDeviceToken(challenge, {
      fetchImpl: fakeFetch,
      sleep: async () => {},
      maxAttempts: 5,
    });
    expect(token.accessToken).toBe(issuedToken);
    expect(pollCount).toBe(2);

    const dir = mkdtempSync(join(tmpdir(), 'gv-or-cache-'));
    try {
      const cachePath = join(dir, 'openrouter-user-models.json');
      const live = await fetchOpenRouterUserModelIds('test-key-value', { cachePath, fetchImpl: fakeFetch });
      expect(live.source).toBe('user-endpoint');
      expect(live.modelIds).toEqual(['anthropic/claude-sonnet-4', 'openai/gpt-5']);

      const fromCache = await fetchOpenRouterUserModelIds('test-key-value', {
        cachePath,
        fetchImpl: (async () => { throw new Error('offline'); }) as unknown as typeof fetch,
      });
      expect(fromCache.source).toBe('cache');
      expect(fromCache.modelIds).toEqual(['anthropic/claude-sonnet-4', 'openai/gpt-5']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SSH remote tool shim blocks denied calls before frame dispatch and merges SSH config with Tailscale peers', async () => {
    const dispatched: string[] = [];
    const client = createSshRemoteToolClient({
      target: { host: 'gpu-box.tail.ts.net', user: 'ops', remoteCwd: '/srv/app' },
      authorize: (tool, params) => {
        if (tool === 'exec' && String(params['command'] ?? '').includes('rm -rf')) {
          return { allowed: false, reason: 'Blocked catastrophic command locally' };
        }
        return { allowed: true };
      },
      sendFrame: async (frame) => {
        dispatched.push(frame);
        const parsed = JSON.parse(frame) as { id: string };
        return JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { output: 'ok', exitCode: 0 } });
      },
    });

    const denied = await client.invoke('exec', { command: 'rm -rf /' });
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain('Blocked catastrophic command locally');
    expect(dispatched.length).toBe(0);

    const allowed = await client.invoke('read', { path: '/srv/app/README.md' });
    expect(dispatched.length).toBe(1);
    expect(allowed.ok).toBe(true);
    expect(allowed.output).toBe('ok');

    const sshHosts = parseSshConfigHosts(`
Host *
  ServerAliveInterval 60
Host prod-worker
  HostName 10.0.0.42
  User deploy
  Port 2222
`);
    expect(sshHosts).toHaveLength(1);
    expect(sshHosts[0]?.alias).toBe('prod-worker');
    expect(sshHosts[0]?.port).toBe(2222);

    const tailscaleJson = JSON.stringify({
      Peer: {
        a: { HostName: 'mac-studio', DNSName: 'mac-studio.tail123.ts.net.', TailscaleIPs: ['100.64.0.9'], Online: true, OS: 'darwin' },
      },
    });
    const tailscalePeers = parseTailscaleStatusJson(tailscaleJson);
    expect(tailscalePeers).toHaveLength(1);
    const merged = discoverRemoteNodes({
      sshConfigText: 'Host prod-worker\n  HostName 10.0.0.42\n  User deploy\n',
      tailscaleStatusJson: tailscaleJson,
    });
    expect(merged.some((n) => n.source === 'ssh-config' && n.label === 'prod-worker')).toBe(true);
    expect(merged.some((n) => n.source === 'tailscale' && n.address === 'mac-studio.tail123.ts.net')).toBe(true);
  });

  test('macOS Seatbelt sandbox backend builds strict profiles and security-audit flags unapproved lifecycle scripts', () => {
    const avail = detectSandboxAvailability({
      platform: 'darwin',
      bwrapPath: null,
      bwrapWorks: false,
      netUnshareWorks: true,
      seatbeltPath: '/usr/bin/sandbox-exec',
      seatbeltWorks: true,
    });
    expect(avail.available).toBe(true);
    expect(avail.backend).toBe('seatbelt');
    expect(avail.networkIsolationGuaranteed).toBe(true);

    const profile = buildSeatbeltProfile({
      workspaceDir: '/Users/dev/project',
      writableExtras: [],
      networkEnabled: false,
      maskHomeDir: '/Users/dev',
    });
    expect(profile).toContain('(deny default)');
    expect(profile).toContain('(deny network*)');
    expect(profile).toContain('(deny file-read* (subpath "/Users/dev/.ssh"))');
    expect(profile).toContain('(allow file-write* (subpath "/Users/dev/project"))');

    const argv = buildSeatbeltArgv({
      seatbeltPath: '/usr/bin/sandbox-exec',
      workspaceDir: '/Users/dev/project',
      writableExtras: [],
      networkEnabled: false,
    });
    expect(argv[0]).toBe('/usr/bin/sandbox-exec');
    expect(argv[1]).toBe('-p');

    const plan = resolveExecSandboxPlan({
      config: { enabled: true, egressAllowlist: [], workspaceWritable: [] },
      availability: avail,
      featureEnabled: true,
      command: 'ls -la',
      workspaceDir: '/Users/dev/project',
      cwd: '/Users/dev/project',
      homeDir: '/Users/dev',
      needs: { needsNetwork: false, needsPrivilege: false },
    });
    expect(plan.sandboxed).toBe(true);
    expect(plan.network).toBe('disabled');
    expect(plan.boundary).toContain('seatbelt:');

    const cleanAudit = auditLifecycleAllowlist({ trustedDependencies: ['esbuild', 'sharp'] });
    expect(cleanAudit).toEqual([]);
    const badAudit = auditLifecycleAllowlist({ trustedDependencies: ['esbuild', '*'] });
    expect(badAudit.length).toBeGreaterThan(0);
  });
});
