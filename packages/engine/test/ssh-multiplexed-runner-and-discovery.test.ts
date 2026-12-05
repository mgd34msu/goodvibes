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
  createMultiplexedShimTransport,
  createSshRemoteToolClient,
  discoverRemoteNodes,
  installSshToolOverrides,
  type SshExecChunkNotification,
  type SshMcpMessageNotification,
  type SshStdioTransport,
} from '../platform/src/platform/runtime/remote/ssh-tool-shim.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';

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
});
