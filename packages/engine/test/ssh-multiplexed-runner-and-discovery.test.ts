// Proves: Multiplexed Python3 SSH tool shim executes concurrent RPCs out-of-order without head-of-line blocking, enforces bounded streaming exec/chunk caps, terminates remote process groups on cancel/AbortSignal, allocates real remote PTYs, forwards remote stdio MCP NDJSON servers, and preserves .goodvibes security boundaries.
// Red when: A slow exec blocks concurrent ping/read calls, cancel leaves remote child processes alive, exec buffers past max_output_bytes, PTY open/resize/write/exit fails, MCP stdio forwarding drops messages, or .goodvibes protection regresses.
// Proves: discoverRemoteNodes() merges and deduplicates SSH config hosts, Tailscale peers, and live ClusterGroupRuntime / daemon peer records into unified DiscoveredRemoteNode entries with explicit sources[] and metadata.
// Red when: Identical hosts across SSH/Tailscale/Cluster duplicate into multiple entries, revoked peers leak, or cluster/daemon metadata (nodeId, role, daemonUrl, sshReachable) is dropped.

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DistributedPeerRecord } from '../platform/src/platform/runtime/remote/distributed-runtime-types.js';
import type { PeerRecord } from '../platform/src/platform/runtime/remote/host/peer-registry.js';
import {
  buildSshToolShimRemoteCommand,
  collectDaemonRemoteDiscoverySources,
  createMultiplexedShimTransport,
  createSshRemoteToolClient,
  discoverRemoteNodes,
  installSshToolOverrides,
  parseSshConfigHosts,
  type SshExecChunkNotification,
  type SshMcpMessageNotification,
  type SshMcpSpawnOptions,
  type SshStdioTransport,
} from '../platform/src/platform/runtime/remote/ssh-tool-shim.js';
import { sanitizeRemoteEnv } from '../platform/src/platform/runtime/remote/ssh-shim-protocol.js';
import {
  wireRemoteMcpSpawner,
  type RemoteStdioMcpSpawner,
} from '../terminal-shell/src/interactive-session-helpers.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { createPermissionConfigReader, PermissionManager } from '../platform/src/platform/permissions/manager.js';
import { PolicyRuntimeState } from '../platform/src/platform/runtime/permissions/policy-runtime.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import { isInvocationAdmitted } from '../platform/src/platform/gate/execution-context.js';
import { executeToolCalls } from '../platform/src/platform/core/orchestrator-tool-runtime.js';
import { withOwnerInput } from '../platform/src/platform/security/turn-input-party.js';

interface LocalShimHarness {
  readonly workspaceDir: string;
  readonly transport: SshStdioTransport;
  readonly close: () => Promise<void>;
}

function startLocalPythonShim(): LocalShimHarness {
  const b64Match = /base64\.b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(buildSshToolShimRemoteCommand());
  if (!b64Match || !b64Match[1]) {
    throw new Error('Could not extract REMOTE_SHIM_PYTHON from buildSshToolShimRemoteCommand().');
  }
  const shimPython = Buffer.from(b64Match[1], 'base64').toString('utf-8');
  const workspaceDir = mkdtempSync(join(tmpdir(), 'gv-ssh-mux-'));
  const proc = Bun.spawn(['python3', '-u', '-c', shimPython], {
    cwd: workspaceDir,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const transport = createMultiplexedShimTransport({
    label: 'local-python3-shim',
    stdin: proc.stdin,
    stdout: proc.stdout,
    stderr: proc.stderr,
    onClose: () => {
      try { proc.kill(); } catch { /* ignore */ }
    },
  });

  return {
    workspaceDir,
    transport,
    async close(): Promise<void> {
      transport.close();
      await proc.exited;
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ESRCH') return false;
    return true;
  }
}

describe('Wave 4B: Multiplexed Streaming/Cancellable SSH Runner (PTY + Remote MCP) + Node Auto-Discovery', () => {
  test('concurrent multiplexed RPCs complete out-of-order without head-of-line blocking and preserve .goodvibes security invariants', async () => {
    const harness = startLocalPythonShim();
    try {
      await harness.transport.ping();

      writeFileSync(join(harness.workspaceDir, 'hello.txt'), 'concurrent-read-ok\n', 'utf-8');
      mkdirSync(join(harness.workspaceDir, '.goodvibes'), { recursive: true });
      writeFileSync(join(harness.workspaceDir, '.goodvibes', 'secrets.json'), '{"secret":"nope"}\n', 'utf-8');

      const client = createSshRemoteToolClient({
        target: { host: 'local-shim', remoteCwd: harness.workspaceDir },
        authorize: () => ({ allowed: true }),
        transport: harness.transport,
      });

      // Start a slow remote exec blocked cleanly in signal.pause() until signaled with SIGUSR1.
      let readyResolve!: (pid: number) => void;
      const readyPromise = new Promise<number>((resolve) => { readyResolve = resolve; });
      let readyBuffer = '';
      let slowFinished = false;

      const blockerScript = [
        'import os,signal',
        'done=False',
        'def h(s,f):',
        ' global done; done=True',
        'signal.signal(signal.SIGUSR1,h)',
        'print(f"READY:{os.getpid()}",flush=True)',
        'while not done: signal.pause()',
        'print("UNBLOCKED",flush=True)',
      ].join('\n');
      const blockerB64 = Buffer.from(blockerScript, 'utf-8').toString('base64');

      const slowExecPromise = client.invoke(
        'exec',
        { command: `python3 -u -c "import base64;exec(base64.b64decode('${blockerB64}').decode())"` },
        {
          onChunk: (chunk) => {
            readyBuffer += chunk.data;
            const m = /READY:(\d+)/.exec(readyBuffer);
            if (m && m[1]) readyResolve(Number(m[1]));
          },
        },
      ).then((result) => {
        slowFinished = true;
        return result;
      });

      const slowPid = await readyPromise;
      expect(slowPid).toBeGreaterThan(0);
      expect(slowFinished).toBe(false);

      // While the slow exec is STILL running in-flight, concurrent ping, read, and security check MUST finish first!
      const [pingResult, readResult, protectedResult] = await Promise.all([
        harness.transport.ping().then(() => 'pong'),
        client.invoke('read', { path: 'hello.txt' }),
        client.invoke('read', { path: '.goodvibes/secrets.json' }),
      ]);

      expect(slowFinished).toBe(false);
      expect(pingResult).toBe('pong');
      expect(readResult.ok).toBe(true);
      expect(readResult.output).toBe('concurrent-read-ok\n');
      expect(protectedResult.ok).toBe(false);
      expect(protectedResult.error).toContain('GoodVibes credential directories');

      // Now unblock the slow remote command and verify it completes cleanly.
      process.kill(slowPid, 'SIGUSR1');
      const slowRes = await slowExecPromise;
      expect(slowRes.ok).toBe(true);
      expect(slowRes.output).toContain(`READY:${slowPid}`);
      expect(slowRes.output).toContain('UNBLOCKED');
    } finally {
      await harness.close();
    }
  });

  test('remote cancel RPC and AbortSignal cleanly terminate remote process groups including SIGTERM-ignoring children', async () => {
    const harness = startLocalPythonShim();
    try {
      await harness.transport.ping();

      // 1. Explicit cancel RPC on a SIGTERM-ignoring process group with a child process -> escalates to SIGKILL.
      const pgScript = [
        'import os,signal,subprocess',
        'signal.signal(signal.SIGTERM,signal.SIG_IGN)',
        'child=subprocess.Popen(["python3","-u","-c","import signal;signal.signal(signal.SIGTERM,signal.SIG_IGN);signal.pause()"])',
        'print(f"PIDS:{os.getpid()}:{child.pid}",flush=True)',
        'while True: signal.pause()',
      ].join('\n');
      const pgB64 = Buffer.from(pgScript, 'utf-8').toString('base64');

      let pidsResolve!: (pids: { readonly parent: number; readonly child: number }) => void;
      const pidsPromise = new Promise<{ readonly parent: number; readonly child: number }>((resolve) => {
        pidsResolve = resolve;
      });
      let acc = '';

      const reqId = 'cancel_target_pg_1';
      const execPromise = harness.transport.sendRequest(
        'exec',
        { command: `python3 -u -c "import base64;exec(base64.b64decode('${pgB64}').decode())"` },
        {
          id: reqId,
          onChunk: (chunk) => {
            acc += chunk.data;
            const m = /PIDS:(\d+):(\d+)/.exec(acc);
            if (m && m[1] && m[2]) {
              pidsResolve({ parent: Number(m[1]), child: Number(m[2]) });
            }
          },
        },
      );

      const { parent, child } = await pidsPromise;
      expect(isPidAlive(parent)).toBe(true);
      expect(isPidAlive(child)).toBe(true);

      const cancelled = await harness.transport.cancel(reqId);
      expect(cancelled).toBe(true);

      const execReply = await execPromise;
      expect(execReply.result?.cancelled).toBe(true);
      expect(execReply.result?.exitCode).not.toBe(0);
      expect(isPidAlive(parent)).toBe(false);
      expect(isPidAlive(child)).toBe(false);

      // Control: cancelling an unknown targetId returns false cleanly.
      expect(await harness.transport.cancel('nonexistent_req_id')).toBe(false);

      // 2. Local AbortSignal automatically dispatches remote cancel RPC and rejects the caller cleanly.
      const client = createSshRemoteToolClient({
        target: { host: 'local-shim', remoteCwd: harness.workspaceDir },
        authorize: () => ({ allowed: true }),
        transport: harness.transport,
      });

      const abortScript = [
        'import os,signal',
        'print(f"ABORT_PID:{os.getpid()}",flush=True)',
        'while True: signal.pause()',
      ].join('\n');
      const abortB64 = Buffer.from(abortScript, 'utf-8').toString('base64');

      let abortPidResolve!: (pid: number) => void;
      const abortPidPromise = new Promise<number>((resolve) => { abortPidResolve = resolve; });
      let abortBuf = '';
      const ac = new AbortController();

      const abortedInvoke = client.invoke(
        'exec',
        { command: `python3 -u -c "import base64;exec(base64.b64decode('${abortB64}').decode())"` },
        {
          signal: ac.signal,
          onChunk: (chunk) => {
            abortBuf += chunk.data;
            const m = /ABORT_PID:(\d+)/.exec(abortBuf);
            if (m && m[1]) abortPidResolve(Number(m[1]));
          },
        },
      );

      const abortPid = await abortPidPromise;
      expect(isPidAlive(abortPid)).toBe(true);
      ac.abort();

      await expect(abortedInvoke).rejects.toThrow(/aborted/i);
      // Confirm transport remains healthy and subsequent RPCs work immediately after abort.
      await harness.transport.ping();
    } finally {
      await harness.close();
    }
  });

  test('bounded streaming exec/chunk caps output, real PTY open/resize/write/exit works, and remote MCP stdio forwarding delivers NDJSON cleanly', async () => {
    const harness = startLocalPythonShim();
    try {
      await harness.transport.ping();

      let allowExec = true;
      const client = createSshRemoteToolClient({
        target: { host: 'local-shim', remoteCwd: harness.workspaceDir },
        authorize: () => (allowExec ? { allowed: true } : { allowed: false, reason: 'Denied by local gate' }),
        transport: harness.transport,
      });

      // 1. Bounded streaming exec/chunk: produce 16 KiB across stdout + stderr with a strict 512-byte cap.
      const chunks: SshExecChunkNotification[] = [];
      const floodScript = [
        'import sys',
        'for i in range(64):',
        ' sys.stdout.write("A"*128+"\\n"); sys.stdout.flush()',
        ' sys.stderr.write("E"*128+"\\n"); sys.stderr.flush()',
      ].join('\n');
      const floodB64 = Buffer.from(floodScript, 'utf-8').toString('base64');

      const cappedRes = await client.invoke(
        'exec',
        { command: `python3 -u -c "import base64;exec(base64.b64decode('${floodB64}').decode())"` },
        {
          maxOutputBytes: 512,
          onChunk: (chunk) => chunks.push(chunk),
        },
      );

      expect(cappedRes.ok).toBe(true);
      expect(cappedRes.truncated).toBe(true);
      expect(chunks.length).toBeGreaterThan(0);
      const totalStreamedBytes = chunks.reduce((sum, c) => sum + Buffer.byteLength(c.data, 'utf-8'), 0);
      expect(totalStreamedBytes).toBeLessThanOrEqual(512);
      expect(Buffer.byteLength(cappedRes.output ?? '', 'utf-8')).toBeLessThanOrEqual(512);

      // Also verify installSshToolOverrides forwards streaming exec chunks to ToolExecuteOptions.onProgress.
      const registry = new ToolRegistry();
      registry.register({
        definition: { name: 'exec', description: 'Run shell', parameters: { type: 'object', properties: {} } },
        async execute() {
          return { callId: 'local', success: false, error: 'should be overridden' };
        },
      });
      installSshToolOverrides(registry, client);
      const progressNotes: string[] = [];
      const execTool = registry.list().find((t) => t.definition.name === 'exec')!;
      const toolRes = await execTool.execute(
        { command: 'printf "stream-progress-ok"' },
        { onProgress: (note) => { if (note) progressNotes.push(note); } },
      );
      expect(toolRes.success).toBe(true);
      expect(progressNotes.join('')).toContain('stream-progress-ok');

      // 2. Local permission gate blocks PTY and MCP when denied.
      allowExec = false;
      await expect(client.openPty({ command: '/bin/sh' })).rejects.toThrow(/Denied by local gate/);
      await expect(client.spawnMcp({ command: 'python3', args: ['-c', 'pass'] })).rejects.toThrow(/Denied by local gate/);
      allowExec = true;

      // 3. Interactive PTY allocation, resize (TIOCSWINSZ), write, data streaming, and clean exit.
      let ptyBuffer = '';
      let sizeMatchedResolve!: () => void;
      const sizeMatchedPromise = new Promise<void>((resolve) => { sizeMatchedResolve = resolve; });
      let ptyExitResolve!: (code: number | null) => void;
      const ptyExitPromise = new Promise<number | null>((resolve) => { ptyExitResolve = resolve; });

      const pty = await client.openPty({
        command: '/bin/sh',
        rows: 24,
        cols: 80,
        onData: (chunk) => {
          ptyBuffer += chunk;
          if (ptyBuffer.includes('PTY_SIZE=40x120')) {
            sizeMatchedResolve();
          }
        },
        onExit: (code) => ptyExitResolve(code),
      });

      expect(pty.pid).toBeGreaterThan(0);
      expect(pty.rows).toBe(24);
      expect(pty.cols).toBe(80);

      await pty.resize(40, 120);
      await pty.write('python3 -c "import os; s=os.get_terminal_size(); print(f\'PTY_SIZE={s.lines}x{s.columns}\', flush=True)"\n');
      await sizeMatchedPromise;
      expect(ptyBuffer).toContain('PTY_SIZE=40x120');

      await pty.write('exit 0\n');
      const ptyExitCode = await ptyExitPromise;
      expect(ptyExitCode).toBe(0);

      // 4. Remote MCP stdio NDJSON forwarding (mcp_spawn / mcp_send / mcp_close).
      const mcpServerScript = [
        'import json,sys',
        'for raw in sys.stdin:',
        ' raw=raw.strip()',
        ' if not raw: continue',
        ' req=json.loads(raw)',
        ' mid=req.get("id"); m=req.get("method")',
        ' if m=="initialize":',
        '  res={"jsonrpc":"2.0","id":mid,"result":{"protocolVersion":"2024-11-05","serverInfo":{"name":"remote-demo-mcp"}}}',
        ' elif m=="tools/list":',
        '  res={"jsonrpc":"2.0","id":mid,"result":{"tools":[{"name":"remote_ping"}]}}',
        ' else:',
        '  res={"jsonrpc":"2.0","id":mid,"result":{"echo":m}}',
        ' sys.stdout.write(json.dumps(res)+"\\n"); sys.stdout.flush()',
      ].join('\n');

      const receivedMcp: SshMcpMessageNotification[] = [];
      let mcpTwoMessagesResolve!: () => void;
      const mcpTwoMessagesPromise = new Promise<void>((resolve) => { mcpTwoMessagesResolve = resolve; });
      let mcpExitResolve!: (code: number | null) => void;
      const mcpExitPromise = new Promise<number | null>((resolve) => { mcpExitResolve = resolve; });

      const mcp = await client.spawnMcp({
        command: 'python3',
        args: ['-u', '-c', mcpServerScript],
        onMessage: (notification) => {
          receivedMcp.push(notification);
          if (receivedMcp.length >= 2) mcpTwoMessagesResolve();
        },
        onExit: (code) => mcpExitResolve(code),
      });

      expect(mcp.pid).toBeGreaterThan(0);
      await mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      await mcpTwoMessagesPromise;

      expect(receivedMcp).toHaveLength(2);
      const firstMsg = receivedMcp[0]?.message as { id: number; result: { serverInfo: { name: string } } };
      const secondMsg = receivedMcp[1]?.message as { id: number; result: { tools: Array<{ name: string }> } };
      expect(firstMsg.id).toBe(1);
      expect(firstMsg.result.serverInfo.name).toBe('remote-demo-mcp');
      expect(secondMsg.id).toBe(2);
      expect(secondMsg.result.tools[0]?.name).toBe('remote_ping');

      await mcp.close();
      await mcpExitPromise;
    } finally {
      await harness.close();
    }
  });

  test('discoverRemoteNodes() merges and deduplicates SSH config, Tailscale peers, ClusterGroupRuntime, and daemon peer registries into unified records', () => {
    const now = 1_700_000_000_000;

    const sshConfigText = `
Host *
  ServerAliveInterval 60
Host gpu-box
  HostName 100.64.0.9
  User ops
  Port 2222
  IdentityFile ~/.ssh/id_gpu
Host bastion
  HostName 10.0.0.1
  User admin
Host sleeping-mac
  HostName 100.64.0.55
  User dev
`;

    const tailscaleStatusJson = JSON.stringify({
      Peer: {
        a: {
          HostName: 'gpu-box',
          DNSName: 'gpu-box.tail123.ts.net.',
          TailscaleIPs: ['100.64.0.9', 'fd7a:115c:a1e0::9'],
          Online: true,
          OS: 'linux',
        },
        b: {
          HostName: 'mac-studio',
          DNSName: 'mac-studio.tail123.ts.net.',
          TailscaleIPs: ['100.64.0.22'],
          Online: false,
          OS: 'darwin',
        },
        c: {
          HostName: 'sleeping-mac',
          DNSName: 'sleeping-mac.tail123.ts.net.',
          TailscaleIPs: ['100.64.0.55'],
          Online: false,
          OS: 'darwin',
        },
      },
    });

    const clusterRuntime = {
      groupState: {
        groupId: 'grp-homelab',
        displayName: 'Homelab Cluster',
        members: [
          { nodeId: 'node-self', displayName: 'local-laptop' },
          { nodeId: 'node-gpu-1', displayName: 'gpu-box' },
          { nodeId: 'node-lan-2', displayName: 'lan-worker' },
        ],
      },
      selfNodeId: 'node-self',
      lastHeardFrom(nodeId: string): number | null {
        if (nodeId === 'node-gpu-1') return now - 5_000;
        if (nodeId === 'node-lan-2') return now - 10_000;
        return null;
      },
    };

    const distributedPeers: DistributedPeerRecord[] = [
      {
        id: 'peer-gpu',
        kind: 'node',
        label: 'gpu-box',
        requestedId: 'node-gpu-1',
        capabilities: ['ssh', 'exec'],
        commands: [],
        status: 'connected',
        pairedAt: now - 100_000,
        lastSeenAt: now - 2_000,
        lastRemoteAddress: '::ffff:100.64.0.9',
        tokens: [],
        metadata: {
          nodeId: 'node-gpu-1',
          daemonUrl: 'http://100.64.0.9:3421',
          role: 'master',
          sshReachable: true,
        },
      },
      {
        id: 'peer-revoked',
        kind: 'node',
        label: 'revoked-host',
        requestedId: 'node-revoked',
        capabilities: ['ssh'],
        commands: [],
        status: 'revoked',
        pairedAt: now - 200_000,
        lastRemoteAddress: '10.99.99.99',
        tokens: [],
        metadata: {},
      },
    ];

    const backendPeers: PeerRecord[] = [
      {
        peerId: 'node-lan-2',
        displayName: 'lan-worker',
        backendKind: 'ssh',
        backendConfig: {
          kind: 'ssh',
          sshHost: '10.0.1.50',
          sshUser: 'worker',
          sshPort: 2200,
          identityRef: 'goodvibes://secrets/ssh-worker',
        },
      },
      {
        peerId: 'docker-local',
        displayName: 'local-docker',
        backendKind: 'docker',
        backendConfig: {
          kind: 'docker',
          containerName: 'devbox',
        },
      },
    ];

    const nodes = discoverRemoteNodes({
      sshConfigText,
      tailscaleStatusJson,
      clusterRuntime,
      clusterPeerEndpoints: {
        'node-gpu-1': {
          ip: '100.64.0.9',
          role: 'master',
          daemonUrl: 'http://100.64.0.9:3421',
          sshReachable: true,
        },
        'node-lan-2': {
          ip: '10.0.1.50',
          role: 'standby',
          daemonUrl: 'http://10.0.1.50:3421',
        },
      },
      now,
      distributedPeers,
      backendPeers,
    });

    // Self node, revoked peer, and non-SSH docker backend must NOT leak as remote SSH nodes.
    expect(nodes.some((n) => n.label === 'local-laptop')).toBe(false);
    expect(nodes.some((n) => n.label === 'revoked-host')).toBe(false);
    expect(nodes.some((n) => n.label === 'local-docker')).toBe(false);

    // Expect exactly 5 deduplicated hosts: gpu-box, bastion, sleeping-mac, mac-studio, lan-worker.
    expect(nodes).toHaveLength(5);

    const gpu = nodes.find((n) => n.label === 'gpu-box');
    expect(gpu).toBeDefined();
    expect(gpu?.source).toBe('ssh-config');
    expect(gpu?.sources).toEqual(['ssh-config', 'tailscale', 'cluster']);
    expect(gpu?.sshAlias).toBe('gpu-box');
    expect(gpu?.address).toBe('100.64.0.9');
    expect(gpu?.tailscaleIp).toBe('100.64.0.9');
    expect(gpu?.tailscaleDnsName).toBe('gpu-box.tail123.ts.net');
    expect(gpu?.os).toBe('linux');
    expect(gpu?.user).toBe('ops');
    expect(gpu?.port).toBe(2222);
    expect(gpu?.identityFile).toBe('~/.ssh/id_gpu');
    expect(gpu?.nodeId).toBe('node-gpu-1');
    expect(gpu?.role).toBe('master');
    expect(gpu?.daemonUrl).toBe('http://100.64.0.9:3421');
    expect(gpu?.groupId).toBe('grp-homelab');
    expect(gpu?.groupName).toBe('Homelab Cluster');
    expect(gpu?.sshReachable).toBe(true);
    expect(gpu?.online).toBe(true);

    const lanWorker = nodes.find((n) => n.label === 'lan-worker');
    expect(lanWorker).toBeDefined();
    expect(lanWorker?.source).toBe('cluster');
    expect(lanWorker?.sources).toEqual(['cluster']);
    expect(lanWorker?.address).toBe('10.0.1.50');
    expect(lanWorker?.nodeId).toBe('node-lan-2');
    expect(lanWorker?.role).toBe('standby');
    expect(lanWorker?.daemonUrl).toBe('http://10.0.1.50:3421');
    expect(lanWorker?.user).toBe('worker');
    expect(lanWorker?.port).toBe(2200);
    expect(lanWorker?.sshReachable).toBe(true);
    expect(lanWorker?.online).toBe(true);

    const sleepingMac = nodes.find((n) => n.label === 'sleeping-mac');
    expect(sleepingMac).toBeDefined();
    expect(sleepingMac?.sources).toEqual(['ssh-config', 'tailscale']);
    expect(sleepingMac?.online).toBe(false);

    const bastion = nodes.find((n) => n.label === 'bastion');
    expect(bastion?.sources).toEqual(['ssh-config']);
    expect(bastion?.online).toBe(true);

    const macStudio = nodes.find((n) => n.label === 'mac-studio');
    expect(macStudio?.sources).toEqual(['tailscale']);
    expect(macStudio?.online).toBe(false);
  });

  test('security boundaries: openPty rejects command+argv, local gate sees env, dangerous env vars are stripped, and .goodvibes cwd is blocked', async () => {
    const harness = startLocalPythonShim();
    try {
      await harness.transport.ping();
      mkdirSync(join(harness.workspaceDir, '.goodvibes', 'credentials'), { recursive: true });
      mkdirSync(join(harness.workspaceDir, '.goodvibes', 'worktrees', 'wt1'), { recursive: true });

      const seenAuthCalls: Array<{ readonly tool: string; readonly params: Record<string, unknown> }> = [];
      const client = createSshRemoteToolClient({
        target: { host: 'local-shim', remoteCwd: harness.workspaceDir },
        authorize: (tool, params) => {
          seenAuthCalls.push({ tool, params });
          return { allowed: true };
        },
        transport: harness.transport,
      });

      // 1. Both command and argv set -> rejected in TS client (before authorize), TS transport, and Python shim.
      await expect(
        client.openPty({ command: 'echo harmless', argv: ['/bin/sh', '-c', 'echo bypass'] }),
      ).rejects.toThrow(/either command or argv, not both/i);
      expect(seenAuthCalls).toHaveLength(0);

      await expect(
        harness.transport.openPty({ command: 'echo harmless', argv: ['/bin/sh', '-c', 'echo bypass'] }),
      ).rejects.toThrow(/either command or argv, not both/i);

      const rawBothReply = await harness.transport.sendRequest('pty_open', {
        ptyId: 'pty_both_rejected',
        command: 'echo harmless',
        argv: ['/bin/sh', '-c', 'echo bypass'],
      });
      expect(rawBothReply.error?.message).toMatch(/either command or argv, not both/i);

      // 2. Dangerous dynamic-linker / code-injection env vars are stripped in TS AND Python; benign env passes through.
      const poisonedEnv: Record<string, string> = {
        LD_PRELOAD: '/tmp/evil.so',
        LD_LIBRARY_PATH: '/tmp/evil',
        DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
        BASH_ENV: '/tmp/evil.sh',
        ENV: '/tmp/evil.sh',
        PYTHONSTARTUP: '/tmp/evil.py',
        PYTHONPATH: '/tmp/evil_py',
        NODE_OPTIONS: '--require=/tmp/evil.js',
        SAFE_MARKER: 'kept-value',
      };
      const inspectEnvCmd = 'python3 -c "import json,os; ks=[\'LD_PRELOAD\',\'LD_LIBRARY_PATH\',\'DYLD_INSERT_LIBRARIES\',\'BASH_ENV\',\'ENV\',\'PYTHONSTARTUP\',\'PYTHONPATH\',\'NODE_OPTIONS\',\'SAFE_MARKER\']; print(json.dumps({k:os.environ.get(k) for k in ks}))"';

      const clientExecEnv = await client.invoke('exec', { command: inspectEnvCmd, env: poisonedEnv });
      expect(clientExecEnv.ok).toBe(true);
      const parsedClientEnv = JSON.parse((clientExecEnv.output ?? '').trim()) as Record<string, string | null>;
      expect(parsedClientEnv['SAFE_MARKER']).toBe('kept-value');
      for (const blocked of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'ENV', 'PYTHONSTARTUP', 'PYTHONPATH', 'NODE_OPTIONS']) {
        expect(parsedClientEnv[blocked]).toBeNull();
      }

      // Bypass TS client directly onto raw Python exec to prove Python strips independently.
      const rawExecEnv = await harness.transport.sendRequest('exec', { command: inspectEnvCmd, env: poisonedEnv });
      expect(rawExecEnv.error).toBeUndefined();
      const parsedRawEnv = JSON.parse((rawExecEnv.result?.output ?? '').trim()) as Record<string, string | null>;
      expect(parsedRawEnv['SAFE_MARKER']).toBe('kept-value');
      for (const blocked of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'BASH_ENV', 'ENV', 'PYTHONSTARTUP', 'PYTHONPATH', 'NODE_OPTIONS']) {
        expect(parsedRawEnv[blocked]).toBeNull();
      }

      // 3. openPty and spawnMcp pass env to the local permission gate AND strip dangerous vars before spawn.
      let ptyOut = '';
      let ptyExitResolve!: (code: number | null) => void;
      const ptyExitDone = new Promise<number | null>((resolve) => { ptyExitResolve = resolve; });
      const pty = await client.openPty({
        argv: ['python3', '-c', 'import os; print(f"PTY_ENV:{os.environ.get(\'LD_PRELOAD\')}:{os.environ.get(\'NODE_OPTIONS\')}:{os.environ.get(\'SAFE_MARKER\')}", flush=True)'],
        env: poisonedEnv,
        onData: (chunk) => { ptyOut += chunk; },
        onExit: (code) => ptyExitResolve(code),
      });
      expect(pty.pid).toBeGreaterThan(0);
      await ptyExitDone;
      expect(ptyOut).toContain('PTY_ENV:None:None:kept-value');
      const ptyAuth = seenAuthCalls.find((c) => c.params['pty'] === true);
      expect((ptyAuth?.params['env'] as Record<string, string> | undefined)?.['LD_PRELOAD']).toBe('/tmp/evil.so');

      let mcpMsgResolve!: (msg: Record<string, unknown>) => void;
      const mcpMsgPromise = new Promise<Record<string, unknown>>((resolve) => { mcpMsgResolve = resolve; });
      let mcpExitResolve!: (code: number | null) => void;
      const mcpExitDone = new Promise<number | null>((resolve) => { mcpExitResolve = resolve; });
      const mcp = await client.spawnMcp({
        command: 'python3',
        args: ['-u', '-c', 'import json,os,sys; print(json.dumps({"ld":os.environ.get("LD_PRELOAD"),"py":os.environ.get("PYTHONPATH"),"safe":os.environ.get("SAFE_MARKER")}),flush=True)'],
        env: poisonedEnv,
        onMessage: (n) => {
          if (n.message && typeof n.message === 'object') {
            mcpMsgResolve(n.message as Record<string, unknown>);
          }
        },
        onExit: (code) => mcpExitResolve(code),
      });
      expect(mcp.pid).toBeGreaterThan(0);
      const mcpEnvResult = await mcpMsgPromise;
      await mcpExitDone;
      expect(mcpEnvResult).toEqual({ ld: null, py: null, safe: 'kept-value' });
      const mcpAuth = seenAuthCalls.find((c) => c.params['mcp'] === true);
      expect((mcpAuth?.params['env'] as Record<string, string> | undefined)?.['PYTHONPATH']).toBe('/tmp/evil_py');

      // 4. .goodvibes cwd is blocked before spawning in exec (single & batched), pty_open, and mcp_spawn; worktree root allowed.
      const gvExecSingle = await client.invoke('exec', { command: 'pwd', cwd: '.goodvibes' });
      expect(gvExecSingle.ok).toBe(false);
      expect(gvExecSingle.error).toContain('GoodVibes credential directories');

      const gvExecBatch = await client.invoke('exec', {
        commands: [{ cmd: 'pwd', working_dir: '.goodvibes/credentials' }],
      });
      expect(gvExecBatch.ok).toBe(false);
      expect(gvExecBatch.error).toContain('GoodVibes credential directories');

      await expect(
        client.openPty({ command: 'pwd', cwd: '.goodvibes' }),
      ).rejects.toThrow(/GoodVibes credential directories/);

      await expect(
        client.spawnMcp({ command: 'python3', args: ['-c', 'pass'], cwd: '.goodvibes' }),
      ).rejects.toThrow(/GoodVibes credential directories/);

      // Control: legitimate worktree root under .goodvibes/worktrees/<id> remains usable as cwd.
      const wtExec = await client.invoke('exec', { command: 'pwd', cwd: '.goodvibes/worktrees/wt1' });
      expect(wtExec.ok).toBe(true);
      expect(wtExec.output).toContain('wt1');
    } finally {
      await harness.close();
    }
  });

  test('resilience & bounds: SIGTERM cleans child process groups without deadlock, oversized edit & duplicate IDs fail cleanly, and transport handles disconnect/overflow/stdin errors', async () => {
    // 1. SIGTERM on Python shim exits promptly via self-pipe and kills child process groups (no signal-handler deadlock).
    const b64Match = /base64\.b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(buildSshToolShimRemoteCommand());
    expect(b64Match?.[1]).toBeDefined();
    const shimPython = Buffer.from(b64Match![1]!, 'base64').toString('utf-8');
    const termWorkspace = mkdtempSync(join(tmpdir(), 'gv-ssh-sigterm-'));
    const termProc = Bun.spawn(['python3', '-u', '-c', shimPython], {
      cwd: termWorkspace,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const termTransport = createMultiplexedShimTransport({
      label: 'sigterm-test-shim',
      stdin: termProc.stdin,
      stdout: termProc.stdout,
      stderr: termProc.stderr,
    });
    try {
      await termTransport.ping();
      let childPidResolve!: (pid: number) => void;
      const childPidPromise = new Promise<number>((resolve) => { childPidResolve = resolve; });
      let childBuf = '';
      const longExecOutcome = termTransport.sendRequest(
        'exec',
        { command: 'python3 -u -c "import os,signal; print(f\'CHILD:{os.getpid()}\', flush=True); signal.pause()"' },
        {
          onChunk: (chunk) => {
            childBuf += chunk.data;
            const m = /CHILD:(\d+)/.exec(childBuf);
            if (m && m[1]) childPidResolve(Number(m[1]));
          },
        },
      ).then(
        (reply) => ({ settled: 'resolved' as const, cancelled: reply.result?.cancelled === true }),
        () => ({ settled: 'rejected' as const, cancelled: true }),
      );
      const childPid = await childPidPromise;
      expect(isPidAlive(childPid)).toBe(true);

      // Send SIGTERM directly to the Python shim process; it must clean up and exit without deadlocking.
      termProc.kill('SIGTERM');
      const shimExitCode = await termProc.exited;
      expect(shimExitCode).toBe(0);
      expect(isPidAlive(childPid)).toBe(false);
      // Either the shim emitted a cancelled response before exiting or failAll rejected on EOF.
      const execOutcome = await longExecOutcome;
      expect(execOutcome.cancelled).toBe(true);
    } finally {
      termTransport.close();
      rmSync(termWorkspace, { recursive: true, force: true });
    }

    // 2. Oversized edit (> 2 MiB), duplicate mcpId/ptyId rollback, and failAll() invoking PTY/MCP exit listeners on abrupt disconnect.
    const harness = startLocalPythonShim();
    try {
      await harness.transport.ping();
      const hugeFile = join(harness.workspaceDir, 'huge.txt');
      writeFileSync(hugeFile, 'x'.repeat(2 * 1024 * 1024 + 64), 'utf-8');
      const editReply = await harness.transport.sendRequest('edit', {
        path: 'huge.txt',
        find: 'xxx',
        replace: 'yyy',
      });
      expect(editReply.error?.message).toMatch(/File too large to edit/i);

      // Failed spawn must release its reserved ID so a subsequent spawn with the same ID succeeds.
      const failedMcp = await harness.transport.sendRequest('mcp_spawn', {
        mcpId: 'reuse_mcp_id',
        command: '/nonexistent/goodvibes-missing-binary',
      });
      expect(failedMcp.error).toBeDefined();

      const liveMcp = await harness.transport.sendRequest('mcp_spawn', {
        mcpId: 'reuse_mcp_id',
        command: 'python3',
        args: ['-u', '-c', 'import signal; signal.pause()'],
      });
      expect(liveMcp.error).toBeUndefined();
      const dupMcp = await harness.transport.sendRequest('mcp_spawn', {
        mcpId: 'reuse_mcp_id',
        command: 'python3',
        args: ['-u', '-c', 'import signal; signal.pause()'],
      });
      expect(dupMcp.error?.message).toMatch(/Duplicate mcpId/i);
      await harness.transport.sendRequest('mcp_close', { mcpId: 'reuse_mcp_id' });

      // Abrupt transport disconnect invokes registered PTY & MCP exit listeners with synthetic non-zero exit instead of hanging.
      let ptyDisconnectCode: number | null | undefined;
      let ptyDisconnectResolve!: () => void;
      const ptyDisconnectPromise = new Promise<void>((resolve) => { ptyDisconnectResolve = resolve; });
      await harness.transport.openPty({
        argv: ['python3', '-u', '-c', 'import signal; signal.pause()'],
        onExit: (code) => {
          ptyDisconnectCode = code;
          ptyDisconnectResolve();
        },
      });

      let mcpDisconnectCode: number | null | undefined;
      let mcpDisconnectStderr: string | undefined;
      let mcpDisconnectResolve!: () => void;
      const mcpDisconnectPromise = new Promise<void>((resolve) => { mcpDisconnectResolve = resolve; });
      await harness.transport.spawnMcp({
        command: 'python3',
        args: ['-u', '-c', 'import signal; signal.pause()'],
        onExit: (code, stderr) => {
          mcpDisconnectCode = code;
          mcpDisconnectStderr = stderr;
          mcpDisconnectResolve();
        },
      });

      harness.transport.close();
      await Promise.all([ptyDisconnectPromise, mcpDisconnectPromise]);
      expect(ptyDisconnectCode).toBe(-1);
      expect(mcpDisconnectCode).toBe(-1);
      expect(mcpDisconnectStderr).toContain('closed');
    } finally {
      await harness.close();
    }

    // 3. Transport catches async stdin write/flush rejections without unhandled promise rejection.
    let stdinCloseCalled = false;
    const asyncFailStdout = new ReadableStream<Uint8Array>({
      start() { /* stays open until cancelled */ },
    });
    const asyncFailTransport = createMultiplexedShimTransport({
      label: 'async-stdin-fail',
      stdin: {
        write: () => Promise.reject(new Error('broken pipe async write')),
        flush: () => Promise.reject(new Error('broken pipe async flush')),
      },
      stdout: asyncFailStdout,
      onClose: () => { stdinCloseCalled = true; },
    });
    await expect(asyncFailTransport.ping()).rejects.toThrow(/stdin write failed/i);
    expect(stdinCloseCalled).toBe(true);

    // 4. Transport enforces 32 MiB readBuffer cap on unterminated stdout stream and tears down cleanly.
    let overflowClosed = false;
    let overflowController!: ReadableStreamDefaultController<Uint8Array>;
    const overflowStdout = new ReadableStream<Uint8Array>({
      start(controller) { overflowController = controller; },
    });
    const overflowTransport = createMultiplexedShimTransport({
      label: 'overflow-transport',
      stdin: { write: () => 0 },
      stdout: overflowStdout,
      onClose: () => { overflowClosed = true; },
    });
    const pendingPing = overflowTransport.ping();
    const oneMiB = new Uint8Array(1024 * 1024).fill(65); // 'A' with no newline
    for (let i = 0; i < 33; i++) {
      try { overflowController.enqueue(oneMiB); } catch { break; }
    }
    await expect(pendingPing).rejects.toThrow(/maximum read buffer size/i);
    expect(overflowClosed).toBe(true);
  });

  test('discovery hardening: excludes ClusterGroupRuntime self-node via authorityOrigin/keyMaterial, isolates Match blocks with first-match-wins, and keeps conflicting FQDNs separate', () => {
    const now = 1_700_000_000_000;

    // 1. Real ClusterGroupRuntime exposes authorityOrigin and keyMaterial.node.nodeId (not selfNodeId).
    const nodesByOrigin = discoverRemoteNodes({
      sshConfigText: '',
      clusterRuntime: {
        groupState: {
          groupId: 'grp-1',
          displayName: 'Lab',
          members: [
            { nodeId: 'node-local', displayName: 'my-workstation' },
            { nodeId: 'node-peer', displayName: 'peer-box' },
          ],
        },
        authorityOrigin: 'node-local',
        lastHeardFrom: (id) => (id === 'node-peer' ? now - 1_000 : null),
      },
      now,
    });
    expect(nodesByOrigin.map((n) => n.nodeId)).toEqual(['node-peer']);

    const nodesByKeyMaterial = discoverRemoteNodes({
      sshConfigText: '',
      clusterRuntime: {
        groupState: {
          groupId: 'grp-2',
          displayName: 'Lab 2',
          members: [
            { nodeId: 'node-km-self', displayName: 'local-km' },
            { nodeId: 'node-km-peer', displayName: 'remote-km' },
          ],
        },
        // Production ClusterGroupRuntime populates BOTH authorityOrigin (authority-node-id) and keyMaterial.node.nodeId (cluster-node-id) with distinct UUIDs.
        authorityOrigin: 'distinct-authority-uuid',
        keyMaterial: { node: { nodeId: 'node-km-self' } },
        lastHeardFrom: (id) => (id === 'node-km-peer' ? now - 1_000 : null),
      },
      now,
    });
    expect(nodesByKeyMaterial.map((n) => n.nodeId)).toEqual(['node-km-peer']);

    // sanitizeRemoteEnv strips glibc dynamic-linker vars and case-insensitive variants
    expect(
      sanitizeRemoteEnv({
        SAFE_KEY: 'ok',
        GCONV_PATH: '/tmp/evil',
        glibc_tunables: 'glibc.malloc.check=1',
        ld_preload: '/tmp/evil.so',
        TZDIR: '/tmp/tz',
      }),
    ).toEqual({ SAFE_KEY: 'ok' });

    // 2. parseSshConfigHosts resets on Match blocks and preserves OpenSSH first-match-wins semantics.
    const parsedHosts = parseSshConfigHosts(`
Host app
  HostName 10.1.0.10
  User alice
  User bob
  Port 2201
  Port 9999
  IdentityFile ~/.ssh/id_first
  IdentityFile ~/.ssh/id_second
Match host *.corp.internal
  HostName 127.0.0.1
  User root
  Port 2222
  IdentityFile ~/.ssh/id_leaked
Host app
  User charlie
  Port 4444
Host db
  HostName db.internal
Match all
  User leaked-from-match-all
`);
    expect(parsedHosts).toEqual([
      {
        alias: 'app',
        hostName: '10.1.0.10',
        user: 'alice',
        port: 2201,
        identityFile: '~/.ssh/id_first',
      },
      {
        alias: 'db',
        hostName: 'db.internal',
      },
    ]);

    // 3. findMatchingNode must NOT merge conflicting FQDNs that share only a short prefix (gpu.prod.internal vs gpu.staging.internal).
    const fqdnNodes = discoverRemoteNodes({
      sshConfigText: `
Host prod-gpu
  HostName gpu.prod.internal
`,
      tailscaleStatusJson: JSON.stringify({
        Peer: {
          staging: {
            HostName: 'gpu',
            DNSName: 'gpu.staging.internal.',
            TailscaleIPs: ['100.64.9.9'],
            Online: true,
          },
        },
      }),
      clusterNodes: [
        {
          id: 'c-prod-short',
          name: 'prod-gpu',
          address: 'prod-gpu',
          online: true,
        },
      ],
    });
    // prod-gpu (gpu.prod.internal) merges with domainless cluster node 'prod-gpu', while gpu.staging.internal stays separate!
    expect(fqdnNodes).toHaveLength(2);
    const prod = fqdnNodes.find((n) => n.hostName === 'gpu.prod.internal');
    const staging = fqdnNodes.find((n) => n.tailscaleDnsName === 'gpu.staging.internal');
    expect(prod).toBeDefined();
    expect(staging).toBeDefined();
    expect(prod?.sources).toEqual(['ssh-config', 'cluster']);
    expect(staging?.sources).toEqual(['tailscale']);
  });

  test('collectDaemonRemoteDiscoverySources() extracts daemon peers, backends, and cluster nodes and degrades cleanly offline', async () => {
    // 1. Offline / unavailable daemon probe returns empty sources without invoking any RPC
    let invokedOffline = false;
    const offlineSources = await collectDaemonRemoteDiscoverySources({
      probe: () => ({ available: false }),
      invoke: async <T>(): Promise<T> => {
        invokedOffline = true;
        return {} as T;
      },
    });
    expect(offlineSources).toEqual({});
    expect(invokedOffline).toBe(false);

    // 2. Reachable daemon returning distributed peers, SSH backends, and cluster members feeds discoverRemoteNodes()
    const onlineSources = await collectDaemonRemoteDiscoverySources({
      probe: () => ({ available: true }),
      invoke: async <T>(methodId: string): Promise<T> => {
        if (methodId === 'remote.peers.list') {
          return {
            peers: [
              {
                id: 'peer-gpu-1',
                kind: 'node',
                label: 'gpu-worker',
                status: 'connected',
                capabilities: ['ssh'],
                commands: [],
                permissions: [],
                lastRemoteAddress: '10.90.0.12',
                lastSeenAt: 1_700_000_000_000,
                metadata: { hostname: 'gpu-worker.lan', sshUser: 'ops', sshPort: 2222 },
              },
            ],
          } as T;
        }
        if (methodId === 'remote.backends.list') {
          return {
            backends: [
              {
                peerId: 'backend-build',
                displayName: 'build-box',
                backendConfig: { kind: 'ssh', sshHost: '10.90.0.44', sshUser: 'ci', sshPort: 2200 },
              },
            ],
          } as T;
        }
        if (methodId === 'capabilities.run') {
          return {
            data: {
              groupId: 'grp-lab',
              groupName: 'Lab Cluster',
              members: [
                { nodeId: 'node-self', displayName: 'this-machine', isThisMachine: true, heardSinceStart: true, lastSeenAt: 1_700_000_000_000 },
                { nodeId: 'node-mac', displayName: 'studio-mac', isThisMachine: false, heardSinceStart: true, lastSeenAt: 1_700_000_000_500 },
              ],
            },
          } as T;
        }
        throw new Error(`unexpected method ${methodId}`);
      },
    });

    const nodes = discoverRemoteNodes({
      sshConfigText: `
Host gpu-worker
  HostName 10.90.0.12
  User ops
  Port 2222
`,
      ...onlineSources,
    });
    expect(nodes.map((n) => n.label).sort()).toEqual(['build-box', 'gpu-worker', 'studio-mac']);
    const gpu = nodes.find((n) => n.label === 'gpu-worker');
    expect(gpu?.sources).toEqual(['ssh-config', 'cluster']);
    const mac = nodes.find((n) => n.label === 'studio-mac');
    expect(mac?.groupId).toBe('grp-lab');
    expect(mac?.groupName).toBe('Lab Cluster');
    expect(mac?.online).toBe(true);
    // Self machine from cluster.nodes must be excluded
    expect(nodes.find((n) => n.label === 'this-machine')).toBeUndefined();
  });

  test('installSshToolOverrides routes interactive exec through live openPty() with pty: true and wireRemoteMcpSpawner binds/clears setRemoteStdioSpawner', async () => {
    const harness = startLocalPythonShim();
    try {
      await harness.transport.ping();
      const client = createSshRemoteToolClient({
        target: { host: 'local-shim', remoteCwd: harness.workspaceDir },
        authorize: () => ({ allowed: true }),
        transport: harness.transport,
      });

      const registry = new ToolRegistry();
      registry.register({
        definition: {
          name: 'exec',
          description: 'Run shell commands',
          parameters: { type: 'object', properties: {} },
        },
        execute: async () => ({ success: false, output: 'local-should-not-run' }),
      });
      installSshToolOverrides(registry, client);
      const execTool = registry.list().find((t) => t.definition.name === 'exec')!;

      // 1. Top-level interactive: true routes through openPty and streams via onProgress
      const progressChunks: string[] = [];
      const topRes = await execTool.execute(
        {
          interactive: true,
          command: 'python3 -c "import sys; print(\'PTY_ISATTY:\' + str(sys.stdout.isatty()))"',
        },
        {
          callId: 'pty-top-1',
          onProgress: (chunk) => {
            if (chunk) progressChunks.push(chunk);
          },
        },
      );
      expect(topRes.success).toBe(true);
      expect(topRes.pty).toBe(true);
      expect(topRes.output).toContain('PTY_ISATTY:True');
      expect(progressChunks.join('')).toContain('PTY_ISATTY:True');

      // 2. commands[] entry with interactive: true routes through openPty and reports nonzero exit as failure
      const arrOk = await execTool.execute(
        {
          commands: [{ cmd: 'python3 -c "import sys; print(\'ARR_PTY:\' + str(sys.stdout.isatty()))"', interactive: true }],
        },
        { callId: 'pty-arr-1' },
      );
      expect(arrOk.success).toBe(true);
      expect(arrOk.pty).toBe(true);
      expect(arrOk.output).toContain('ARR_PTY:True');

      const arrFail = await execTool.execute(
        {
          commands: [{ cmd: 'python3 -c "import sys; print(\'FAIL_PTY\'); sys.exit(7)"', interactive: true }],
        },
        { callId: 'pty-arr-2' },
      );
      expect(arrFail.success).toBe(false);
      expect(arrFail.pty).toBe(true);
      expect(arrFail.output).toContain('FAIL_PTY');
      expect(arrFail.error).toContain('7');

      // 3. wireRemoteMcpSpawner binds setRemoteStdioSpawner, adapts SshRemoteMcpHandle to newline-delimited JSON-RPC channel, and clears it on cleanup
      const cleanups: Array<() => void> = [];
      let boundSpawner: ((opts: { readonly command: string; readonly args: readonly string[] }) => Promise<{
        send(line: string): void;
        onMessage(cb: (line: string) => void): void;
        onExit(cb: (code: number | null, signal?: string | null) => void): void;
        close(): Promise<void>;
      }>) | null | undefined = undefined;
      const fakeMcpRegistry = {
        setRemoteStdioSpawner(spawner: typeof boundSpawner) {
          boundSpawner = spawner;
        },
      };
      const attachment = {
        target: client.target,
        sshClient: client,
        transport: harness.transport,
        overridden: ['exec'],
      };
      expect(wireRemoteMcpSpawner(fakeMcpRegistry, attachment, (fn) => cleanups.push(fn))).toBe(true);
      expect(typeof boundSpawner).toBe('function');

      const echoMcp = 'import json,sys\nfor line in sys.stdin:\n d=json.loads(line); print(json.dumps({"jsonrpc":"2.0","id":d["id"],"result":{"ok":True}}),flush=True)\n';
      const channel = await boundSpawner!({ command: 'python3', args: ['-u', '-c', echoMcp] });
      const receivedLines: string[] = [];
      let resolveMsg!: () => void;
      const msgPromise = new Promise<void>((resolve) => { resolveMsg = resolve; });
      channel.onMessage((line) => {
        receivedLines.push(line);
        resolveMsg();
      });
      channel.send(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} }));
      await msgPromise;
      expect(JSON.parse(receivedLines[0]!).id).toBe(7);
      await channel.close();

      for (const fn of cleanups) fn();
      expect(boundSpawner).toBeNull();
      // Registry without setRemoteStdioSpawner returns false safely
      expect(wireRemoteMcpSpawner({}, attachment)).toBe(false);
    } finally {
      await harness.close();
    }
  });

  test('wireRemoteMcpSpawner buffers early messages, latches fast exits, and defaults cwd to target.remoteCwd; installSshToolOverrides enforces PTY command/timeout/output safety without double-prompting', async () => {
    // 1. wireRemoteMcpSpawner buffers messages and latches exit emitted BEFORE spawnMcp resolves and attaches target.remoteCwd by default
    let seenSpawnCwd: string | undefined;
    let boundSpawner: RemoteStdioMcpSpawner | null = null;
    const earlyLines: string[] = [];
    const exitCodes: Array<number | null> = [];
    const syntheticAttachment = {
      target: { host: 'remote-mcp-host', remoteCwd: '/srv/remote-app' },
      transport: {} as unknown as SshStdioTransport,
      overridden: ['exec'],
      sshClient: {
        target: { host: 'remote-mcp-host', remoteCwd: '/srv/remote-app' },
        invoke: async () => ({ ok: true, output: '' }),
        cancel: async () => true,
        openPty: async () => {
          throw new Error('unused');
        },
        spawnMcp: async (opts: SshMcpSpawnOptions) => {
          seenSpawnCwd = opts.cwd;
          // Emit two messages and an immediate exit BEFORE spawnMcp even returns!
          opts.onMessage?.({ mcpId: 'mcp_1', raw: '{"jsonrpc":"2.0","id":1,"result":{"early":true}}' });
          opts.onMessage?.({ mcpId: 'mcp_1', message: { jsonrpc: '2.0', id: 2, result: { second: true } } });
          opts.onExit?.(42, 'fast-exit-stderr');
          return {
            mcpId: 'mcp_1',
            pid: 999,
            send: async () => {},
            close: async () => {},
            onMessage: () => () => {},
            onExit: () => () => {},
          };
        },
      },
    };
    const registryTarget = {
      setRemoteStdioSpawner(spawner: typeof boundSpawner) {
        boundSpawner = spawner;
      },
    };
    expect(wireRemoteMcpSpawner(registryTarget, syntheticAttachment)).toBe(true);
    expect(typeof boundSpawner).toBe('function');

    const channel = await boundSpawner!({ command: 'node', args: ['server.js'] });
    expect(seenSpawnCwd).toBe('/srv/remote-app');
    // Attach listeners AFTER spawnMcp resolved -> buffered early messages and latched fast exit must replay immediately
    channel.onMessage((line) => earlyLines.push(line));
    channel.onExit((code) => exitCodes.push(code));
    expect(earlyLines).toEqual([
      '{"jsonrpc":"2.0","id":1,"result":{"early":true}}',
      '{"jsonrpc":"2.0","id":2,"result":{"second":true}}',
    ]);
    expect(exitCodes).toEqual([42]);

    // 2. Live Python shim + real ToolRegistry + real PermissionManager:
    //    - empty/whitespace PTY command rejected without calling openPty
    //    - timeout_ms aborts hanging remote PTY command
    //    - max_output_bytes caps accumulated PTY output with truncation notice
    //    - ToolRegistry.execute with PermissionManager prompts ONCE (no double-prompt on PTY or mixed-batch exec),
    //      while direct client.openPty() still triggers authorize('exec', authParams).
    const harness = startLocalPythonShim();
    const configDir = mkdtempSync(join(tmpdir(), 'gv-ssh-pty-perm-'));
    try {
      await harness.transport.ping();
      let ownerPromptCount = 0;
      let directAuthorizeCount = 0;

      const config = new ConfigManager({ configDir: join(configDir, 'config'), workingDir: configDir, surfaceRoot: 'goodvibes' });
      config.set('permissions.mode', 'ask-me');
      const permissions = new PermissionManager(
        async () => {
          ownerPromptCount += 1;
          return { approved: true };
        },
        createPermissionConfigReader(config),
        new PolicyRuntimeState(),
      );

      const client = createSshRemoteToolClient({
        target: { host: 'local-shim', remoteCwd: harness.workspaceDir },
        authorize: async (tool, params, signal) => {
          directAuthorizeCount += 1;
          if (isInvocationAdmitted(tool, params)) return { allowed: true };
          const allowed = await permissions.check(tool, params, undefined, signal ? { signal } : undefined);
          return { allowed };
        },
        transport: harness.transport,
      });

      const registry = new ToolRegistry(permissions);
      registry.register({
        definition: {
          name: 'exec',
          description: 'Run shell commands',
          parameters: { type: 'object', properties: {} },
        },
        execute: async () => ({ callId: 'local', success: false, output: 'local-should-not-run' }),
      });
      installSshToolOverrides(registry, client);
      const execDeps = {
        permissionManager: permissions,
        toolRegistry: registry,
        autonomousSource: () => ({ goal: 'Run remote SSH commands', criteria: [] }),
        hookDispatcher: null,
        runtimeBus: null,
        sessionId: 'ssh-pty-perm',
        emitterContext: () => ({ sessionId: 'ssh-pty-perm', traceId: 'ssh-pty-perm', source: 'orchestrator' as const }),
      };
      const runAdmittedExec = async (callId: string, args: Record<string, unknown>) =>
        (await withOwnerInput(() => executeToolCalls(execDeps, `turn-${callId}`, [{ id: callId, name: 'exec', arguments: args }])))[0]!;

      // 2a. Empty and whitespace-only interactive exec commands are rejected cleanly without opening a PTY
      const emptyRes = await runAdmittedExec('pty-empty-1', { interactive: true });
      expect(emptyRes.success).toBe(false);
      expect(emptyRes.error).toMatch(/non-empty command/i);

      const blankRes = await runAdmittedExec('pty-blank-1', { interactive: true, command: '   ' });
      expect(blankRes.success).toBe(false);
      expect(blankRes.error).toMatch(/non-empty command/i);

      // 2b. Admitted interactive PTY exec prompts owner ONCE (zero extra authorize/checkPermission calls)
      ownerPromptCount = 0;
      directAuthorizeCount = 0;
      const singlePty = await runAdmittedExec(
        'pty-single-1',
        { interactive: true, command: 'python3 -c "print(\'SINGLE_PROMPT_OK\')"' },
      );
      expect(singlePty.success).toBe(true);
      expect(singlePty.output).toContain('SINGLE_PROMPT_OK');
      expect(ownerPromptCount).toBe(1);
      expect(directAuthorizeCount).toBe(0);

      // 2c. Admitted mixed-batch exec (1 PTY item + 1 non-PTY item) prompts owner ONCE total
      ownerPromptCount = 0;
      directAuthorizeCount = 0;
      const mixedBatch = await runAdmittedExec(
        'pty-mixed-1',
        {
          commands: [
            { cmd: 'python3 -c "print(\'BATCH_PTY_OK\')"', interactive: true },
            { cmd: 'python3 -c "print(\'BATCH_STD_OK\')"', interactive: false },
          ],
        },
      );
      expect(mixedBatch.success).toBe(true);
      expect(mixedBatch.output).toContain('BATCH_PTY_OK');
      expect(mixedBatch.output).toContain('BATCH_STD_OK');
      expect(ownerPromptCount).toBe(1);
      expect(directAuthorizeCount).toBe(0);

      // 2d. timeout_ms enforces bounded runtime on a hanging PTY command
      const timedOutRes = await runAdmittedExec(
        'pty-timeout-1',
        { interactive: true, command: 'python3 -c "import time; time.sleep(10)"', timeout_ms: 150 },
      );
      expect(timedOutRes.success).toBe(false);
      expect(timedOutRes.error).toMatch(/timed out after 150ms/i);

      // 2e. Output byte cap truncates oversized PTY output with a clean truncation notice
      const cappedRes = await runAdmittedExec(
        'pty-cap-1',
        {
          interactive: true,
          command: 'python3 -c "print(\'A\' * 2048)"',
          max_output_bytes: 128,
        },
      );
      expect(cappedRes.success).toBe(true);
      expect(cappedRes.output).toContain('[output truncated at 128 bytes]');
      expect(Buffer.byteLength(cappedRes.output ?? '', 'utf8')).toBeLessThan(256);

      // 2f. Direct client.openPty() caller (outside ToolRegistry.execute) still goes through authorize('exec', authParams)
      ownerPromptCount = 0;
      directAuthorizeCount = 0;
      let directExitResolve!: (code: number | null) => void;
      const directExitDone = new Promise<number | null>((resolve) => { directExitResolve = resolve; });
      const directPty = await client.openPty({
        command: 'python3 -c "print(\'DIRECT_OK\')"',
        onExit: (code) => directExitResolve(code),
      });
      expect(directPty.pid).toBeGreaterThan(0);
      await directExitDone;
      expect(directAuthorizeCount).toBe(1);
      expect(ownerPromptCount).toBe(1);
    } finally {
      await harness.close();
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
