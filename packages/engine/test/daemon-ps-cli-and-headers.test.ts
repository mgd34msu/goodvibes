// Proves: Client-origin headers are stamped on interactive and CLI daemon calls; `ps` renders trees, filters, sorts, prefixes, stop/clean/inspect/wait accurately; and all three CLI catalogs/help surfaces accept `ps` with zero flag arity conflicts.
// Red when: Any client call drops origin headers on interactive or command-line branches, `ps` drops filters/prefixes/clean/wait behavior, or a product CLI catalog introduces a flag arity conflict or omits `ps` from parsing/help.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readClientOriginHeaders } from '../daemon-api/src/client-origin-headers.ts';
import {
  CALL_CLIENT_HOST_HEADER,
  CALL_CLIENT_PID_HEADER,
  CALL_CLIENT_PROGRAM_HEADER,
  CALL_CLIENT_STARTED_AT_HEADER,
  CALL_PROGRAM_HEADER,
  clientOriginHeaders,
  markCommandLineCall,
  programCallHeaders,
  setProgramCallContext,
} from '../platform/src/platform/runtime/client/call-context.ts';
import type { FleetDaemonInfo, ProcessNode } from '../platform/src/platform/runtime/fleet/types.ts';
import { parseGoodVibesCli } from '../terminal-shell/src/cli-parser.ts';
import {
  buildProcessTreeIndex,
  formatProcessOrigin,
  isHungProcessNode,
  isOrphanedProcessNode,
  resolveJobIdPrefix,
  runPsCli,
  type PsCleanResponse,
  type PsDaemonInvoke,
  type PsSnapshotResponse,
} from '../terminal-shell/src/ps-cli.ts';
import { callDaemonVerb, resolveRemoteDaemonTarget } from '../terminal-shell/src/cluster-remote-daemon-target.ts';
import { getDisplayWidth } from '../platform/src/platform/utils/terminal-width.ts';
import { boardNodeDetail } from '../terminal-shell/src/work-board-input.ts';
import { createCliSecretsCommand } from '../terminal-shell/src/cli-secrets-command.ts';
import { handlePluginBundlesCommand } from '../terminal-shell/src/plugin-bundles-command.ts';
import { installPluginFromGitSpec } from '../terminal-shell/src/plugin-git-install.ts';
import { applyRuntimeCommandEndpointFlagOverrides as applyTuiEndpointOverrides } from '../terminal-shell/src/cli-config-overrides.ts';
import { runCapabilityCli } from '../terminal-shell/src/capability-cli.ts';
import { runSupportBundleCli } from '../terminal-shell/src/support-bundle-cli.ts';
import type { ConfigManager } from '../platform/src/platform/config/index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

function makeNode(overrides: Partial<ProcessNode> & { readonly id: string }): ProcessNode {
  return {
    id: overrides.id,
    kind: overrides.kind ?? 'agent',
    serves: overrides.serves ?? 'you',
    label: overrides.label ?? overrides.id,
    state: overrides.state ?? 'thinking',
    elapsedMs: overrides.elapsedMs ?? 12_000,
    costState: overrides.costState ?? 'unpriced',
    capabilities: overrides.capabilities ?? {
      interruptible: true,
      killable: true,
      pausable: false,
      resumable: false,
      steerable: false,
    },
    ...(overrides.parentId !== undefined ? { parentId: overrides.parentId } : {}),
    ...(overrides.task !== undefined ? { task: overrides.task } : {}),
    ...(overrides.startedAt !== undefined ? { startedAt: overrides.startedAt } : {}),
    ...(overrides.completedAt !== undefined ? { completedAt: overrides.completedAt } : {}),
    ...(overrides.model !== undefined ? { model: overrides.model } : {}),
    ...(overrides.provider !== undefined ? { provider: overrides.provider } : {}),
    ...(overrides.costUsd !== undefined ? { costUsd: overrides.costUsd } : {}),
    ...(overrides.usage !== undefined ? { usage: overrides.usage } : {}),
    ...(overrides.currentActivity !== undefined ? { currentActivity: overrides.currentActivity } : {}),
    ...(overrides.stall !== undefined ? { stall: overrides.stall } : {}),
    ...(overrides.origin !== undefined ? { origin: overrides.origin } : {}),
    ...(overrides.projectRoot !== undefined ? { projectRoot: overrides.projectRoot } : {}),
    ...(overrides.needsAttention !== undefined ? { needsAttention: overrides.needsAttention } : {}),
    ...(overrides.raw !== undefined ? { raw: overrides.raw } : {}),
  };
}

const SAMPLE_DAEMON: FleetDaemonInfo = {
  host: 'workstation',
  pid: 4242,
  version: '3.9.3',
  startedAt: 1_700_000_000_000,
};

describe('client origin headers', () => {
  test('clientOriginHeaders and programCallHeaders stamp all 4 headers on interactive and command-line branches', () => {
    const direct = clientOriginHeaders('goodvibes-daemon');
    expect(direct[CALL_CLIENT_PROGRAM_HEADER]).toBe('goodvibes-daemon');
    expect(direct[CALL_CLIENT_PID_HEADER]).toBe(String(process.pid));
    expect(direct[CALL_CLIENT_HOST_HEADER]).toBeTruthy();
    expect(Number(direct[CALL_CLIENT_STARTED_AT_HEADER])).toBeGreaterThan(0);

    // Interactive TUI context
    setProgramCallContext({ program: 'tui', project: () => '/tmp/alpha', sessionId: () => 'sess-1' });
    const tuiHeaders = programCallHeaders();
    expect(tuiHeaders[CALL_PROGRAM_HEADER]).toBe('tui');
    expect(tuiHeaders[CALL_CLIENT_PROGRAM_HEADER]).toBe('goodvibes');
    expect(tuiHeaders[CALL_CLIENT_PID_HEADER]).toBe(String(process.pid));
    expect(tuiHeaders[CALL_CLIENT_HOST_HEADER]).toBeTruthy();
    expect(tuiHeaders[CALL_CLIENT_STARTED_AT_HEADER]).toBeTruthy();

    // Interactive Agent context
    setProgramCallContext({ program: 'agent', project: () => '/tmp/beta', sessionId: () => 'sess-2' });
    const agentHeaders = programCallHeaders();
    expect(agentHeaders[CALL_PROGRAM_HEADER]).toBe('agent');
    expect(agentHeaders[CALL_CLIENT_PROGRAM_HEADER]).toBe('goodvibes-agent');
    expect(agentHeaders[CALL_CLIENT_PID_HEADER]).toBe(String(process.pid));
    expect(agentHeaders[CALL_CLIENT_HOST_HEADER]).toBeTruthy();
    expect(agentHeaders[CALL_CLIENT_STARTED_AT_HEADER]).toBeTruthy();

    // Round-trip through daemon-api reader
    const parsedInteractive = readClientOriginHeaders(new Request('http://127.0.0.1:3421/test', { headers: agentHeaders }));
    expect(parsedInteractive?.program).toBe('goodvibes-agent');
    expect(parsedInteractive?.pid).toBe(process.pid);
    expect(parsedInteractive?.host).toBe(agentHeaders[CALL_CLIENT_HOST_HEADER]);
    expect(parsedInteractive?.startedAt).toBe(Number(agentHeaders[CALL_CLIENT_STARTED_AT_HEADER]));

    setProgramCallContext(undefined);

    // Command-line branch must NOT drop origin headers
    markCommandLineCall('daemon');
    const cliHeaders = programCallHeaders();
    expect(cliHeaders[CALL_PROGRAM_HEADER]).toBe('cli');
    expect(cliHeaders[CALL_CLIENT_PROGRAM_HEADER]).toBe('goodvibes-daemon');
    expect(cliHeaders[CALL_CLIENT_PID_HEADER]).toBe(String(process.pid));
    expect(cliHeaders[CALL_CLIENT_HOST_HEADER]).toBeTruthy();
    expect(cliHeaders[CALL_CLIENT_STARTED_AT_HEADER]).toBeTruthy();
  });

  test('IPv6 hosts ([::1] / ::1) are accepted by WebUI normalization and client-origin regexes', () => {
    const transportSource = readFileSync(resolve(REPO_ROOT, 'products/webui/src/lib/goodvibes/transport.ts'), 'utf8');
    const callContextSource = readFileSync(
      resolve(REPO_ROOT, 'packages/engine/platform/src/platform/runtime/client/call-context.ts'),
      'utf8',
    );
    const webuiReMatch = /const SAFE_WEBUI_HOST_RE = \/(.+)\/;/.exec(transportSource);
    const callContextReMatch = /const SAFE_ORIGIN_HOST_RE = \/(.+)\/;/.exec(callContextSource);
    expect(webuiReMatch).not.toBeNull();
    expect(callContextReMatch).not.toBeNull();
    const webuiRe = new RegExp(webuiReMatch![1]!);
    const callContextRe = new RegExp(callContextReMatch![1]!);

    // Strip outer brackets as WebUI does for window.location.hostname === '[::1]'
    const normalize = (raw: string): string | undefined => {
      const trimmed = raw.trim();
      const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1).trim() : trimmed;
      return unwrapped && webuiRe.test(unwrapped) ? unwrapped : undefined;
    };
    expect(transportSource).toContain("trimmed.startsWith('[') && trimmed.endsWith(']')");
    expect(normalize('[::1]')).toBe('::1');
    expect(normalize('::1')).toBe('::1');
    expect(normalize('[fe80::1]')).toBe('fe80::1');
    expect(normalize('workstation.local')).toBe('workstation.local');
    expect(normalize('bad host')).toBeUndefined();
    expect(callContextRe.test('::1')).toBe(true);
    expect(callContextRe.test('fe80::1')).toBe(true);
    expect(callContextRe.test('bad host')).toBe(false);
  });
});

describe('ps CLI engine', () => {
  const sampleNodes: readonly ProcessNode[] = [
    makeNode({
      id: 'contract:c-alpha1',
      kind: 'contract',
      label: 'Ship v3.9.3',
      state: 'executing-tool',
      startedAt: 1_700_000_010_000,
      elapsedMs: 120_000,
      model: 'gpt-5.4',
      provider: 'openai',
      costUsd: 0.42,
      costState: 'priced',
      projectRoot: '/work/repo-alpha',
      origin: { program: 'goodvibes', pid: 1001, host: 'workstation', alive: true },
      currentActivity: { kind: 'tool', text: 'Running unit tests', at: 1_700_000_120_000 },
    }),
    makeNode({
      id: 'agent:a-alpha-child',
      kind: 'agent',
      parentId: 'contract:c-alpha1',
      label: 'Builder',
      state: 'thinking',
      startedAt: 1_700_000_020_000,
      elapsedMs: 90_000,
      model: 'claude-sonnet',
      costUsd: 0.15,
      costState: 'priced',
      projectRoot: '/work/repo-alpha',
      origin: { program: 'goodvibes', pid: 1001, host: 'workstation', alive: true },
    }),
    makeNode({
      id: 'agent:a-orphan',
      kind: 'agent',
      label: 'Orphaned worker',
      state: 'thinking',
      startedAt: 1_700_000_030_000,
      elapsedMs: 300_000,
      projectRoot: '/work/repo-beta',
      origin: { program: 'goodvibes-agent', pid: 2222, host: 'workstation', alive: false },
    }),
    makeNode({
      id: 'agent:a-hung',
      kind: 'agent',
      label: 'Hung worker',
      state: 'stalled',
      startedAt: 1_700_000_005_000,
      elapsedMs: 600_000,
      costUsd: 1.25,
      costState: 'priced',
      projectRoot: '/work/repo-beta',
      origin: { program: 'webui', host: 'laptop' },
      stall: { since: 1_700_000_000_000, quietForMs: 420_000 },
    }),
    makeNode({
      id: 'agent:a-approval',
      kind: 'agent',
      label: 'Waiting approval',
      state: 'awaiting-approval',
      startedAt: 1_700_000_040_000,
      elapsedMs: 45_000,
      projectRoot: '/work/repo-alpha',
      stall: { since: 1_700_000_010_000, quietForMs: 35_000 },
    }),
    makeNode({
      id: 'agent:a-detached',
      kind: 'agent',
      label: 'Detached worker',
      state: 'thinking',
      startedAt: 1_700_000_035_000,
      elapsedMs: 50_000,
      projectRoot: '/work/repo-alpha/sub',
      origin: { program: 'webui', host: 'laptop', detached: true },
    }),
  ];

  const archivedNodes: readonly ProcessNode[] = [
    makeNode({
      id: 'agent:a-done-old',
      kind: 'agent',
      label: 'Archived done job',
      state: 'done',
      startedAt: 1_699_999_000_000,
      completedAt: 1_699_999_060_000,
      elapsedMs: 60_000,
      projectRoot: '/work/repo-alpha',
    }),
  ];

  function makeInvoke(
    overrides?: Partial<{
      readonly snapshotNodes: readonly ProcessNode[];
      readonly archivedNodes: readonly ProcessNode[];
      readonly onCall: (methodId: string, input: Record<string, unknown>, opts: { readonly readOnly?: boolean; readonly explicitUserRequest?: boolean }) => void;
      readonly cleanResponse: PsCleanResponse;
      readonly stopAffected: (id: string, cascade: boolean) => readonly string[];
    }>,
  ): PsDaemonInvoke {
    return async <T = unknown>(
      methodId: string,
      input: Record<string, unknown>,
      options: { readonly readOnly?: boolean; readonly explicitUserRequest?: boolean },
    ) => {
      overrides?.onCall?.(methodId, input, options);
      if (methodId === 'fleet.snapshot') {
        const snap: PsSnapshotResponse = {
          capturedAt: 1_700_000_500_000,
          nodes: overrides?.snapshotNodes ?? sampleNodes,
          totalCount: (overrides?.snapshotNodes ?? sampleNodes).length,
          daemon: SAMPLE_DAEMON,
        };
        return { ok: true, data: snap as T };
      }
      if (methodId === 'fleet.archived.list') {
        return { ok: true, data: { nodes: overrides?.archivedNodes ?? archivedNodes } as T };
      }
      if (methodId === 'fleet.stop') {
        const id = String(input['id'] ?? '');
        const cascade = input['cascade'] !== false;
        const affected = overrides?.stopAffected ? overrides.stopAffected(id, cascade) : [id];
        return { ok: true, data: { affected } as T };
      }
      if (methodId === 'fleet.clean') {
        const resp: PsCleanResponse = overrides?.cleanResponse ?? {
          dryRun: input['dryRun'] === true,
          daemonHost: SAMPLE_DAEMON.host,
          inspected: 5,
          matched: [
            {
              id: 'agent:a-orphan',
              kind: 'agent',
              state: 'thinking',
              label: 'Orphaned worker',
              reason: 'orphaned',
              detail: 'origin pid 2222 exited',
              projectRoot: '/work/repo-beta',
              origin: { program: 'goodvibes-agent', pid: 2222, host: 'workstation', alive: false },
              stopped: input['dryRun'] !== true,
            },
          ],
          stopped: input['dryRun'] === true ? 0 : 1,
          affected: input['dryRun'] === true ? [] : ['agent:a-orphan'],
          skipped: 0,
        };
        return { ok: true, data: resp as T };
      }
      return { ok: false, code: 'METHOD_NOT_FOUND', error: `unknown ${methodId}` };
    };
  }

  test('formatProcessOrigin formats program:pid@host with [dead] and [detached] markers', () => {
    expect(formatProcessOrigin(undefined)).toBe('-');
    expect(formatProcessOrigin({ program: 'goodvibes', pid: 123, host: 'box', alive: true })).toBe('goodvibes:123@box');
    expect(formatProcessOrigin({ program: 'goodvibes-agent', pid: 456, host: 'box', alive: false })).toBe('goodvibes-agent:456@box [dead]');
    expect(formatProcessOrigin({ program: 'webui', host: 'laptop', detached: true })).toBe('webui@laptop [detached]');
    expect(formatProcessOrigin({ program: 'schedule', pid: 99, host: 'box', alive: false, detached: true })).toBe('schedule:99@box [detached]');
  });

  test('resolveJobIdPrefix handles exact, unique prefix, ambiguous prefix, and not-found', () => {
    const exact = resolveJobIdPrefix(sampleNodes, 'agent:a-hung');
    expect(exact.ok).toBe(true);
    if (exact.ok) expect(exact.node.id).toBe('agent:a-hung');

    const unique = resolveJobIdPrefix(sampleNodes, 'contract:c-a');
    expect(unique.ok).toBe(true);
    if (unique.ok) expect(unique.node.id).toBe('contract:c-alpha1');

    const ambiguous = resolveJobIdPrefix(sampleNodes, 'agent:a-');
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) {
      expect(ambiguous.reason).toBe('ambiguous');
      if (ambiguous.reason === 'ambiguous') expect(ambiguous.matches.length).toBe(5);
    }

    const missing = resolveJobIdPrefix(sampleNodes, 'nope-xyz');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('not-found');
  });

  test('ps list renders tree view, --flat, --wide, -q, filters, --sort, --all, --json, and --watch', async () => {
    const run = async (args: readonly string[], json = false, extra?: { readonly maxWatchIterations?: number }) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runPsCli({
        program: 'goodvibes-daemon',
        args,
        json,
        targetUrl: 'http://127.0.0.1:3421',
        invoke: makeInvoke(),
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
        isTty: false,
        sleep: async () => {},
        ...(extra?.maxWatchIterations !== undefined ? { maxWatchIterations: extra.maxWatchIterations } : {}),
      });
      return { code, out: out.join('\n'), err: err.join('\n'), chunks: out };
    };

    // Default tree view
    const tree = await run([]);
    expect(tree.code).toBe(0);
    expect(tree.out).toContain('DAEMON  workstation (pid 4242 · v3.9.3 · http://127.0.0.1:3421)');
    expect(tree.out).toContain('└─ agent:a-alpha-child');
    expect(tree.out).toContain('goodvibes-agent:2222@workstation [dead]');
    expect(tree.out).toContain('webui@laptop [detached]');

    // --flat omits tree connectors
    const flat = await run(['--flat']);
    expect(flat.code).toBe(0);
    expect(flat.out).not.toContain('└─');
    expect(flat.out).toContain('agent:a-alpha-child');

    // --wide adds MODEL and COST
    const wide = await run(['--wide']);
    expect(wide.code).toBe(0);
    expect(wide.out).toContain('MODEL');
    expect(wide.out).toContain('COST');
    expect(wide.out).toContain('gpt-5.4');
    expect(wide.out).toContain('$0.42');

    // -q outputs IDs only, filtered by --orphaned
    const orphaned = await run(['--orphaned', '-q']);
    expect(orphaned.code).toBe(0);
    expect(orphaned.out).toBe('agent:a-orphan');

    // --hung excludes awaiting-approval
    const hung = await run(['--hung', '-q']);
    expect(hung.code).toBe(0);
    expect(hung.out).toBe('agent:a-hung');

    // --project matches basename
    const proj = await run(['--project', 'repo-beta', '-q']);
    expect(proj.code).toBe(0);
    expect(proj.out.split('\n').sort()).toEqual(['agent:a-hung', 'agent:a-orphan']);

    // --sort cost orders highest cost first
    const byCost = await run(['--flat', '--sort', 'cost', '-q']);
    expect(byCost.code).toBe(0);
    expect(byCost.out.split('\n')[0]).toBe('agent:a-hung');

    // --all includes archived nodes
    const withAll = await run(['--all', '-q']);
    expect(withAll.code).toBe(0);
    expect(withAll.out).toContain('agent:a-done-old');

    // --json returns structured payload
    const asJson = await run(['--orphaned'], true);
    expect(asJson.code).toBe(0);
    const parsed = JSON.parse(asJson.out) as { ok: boolean; daemon: FleetDaemonInfo; jobs: ProcessNode[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.daemon.pid).toBe(4242);
    expect(parsed.jobs.map((j) => j.id)).toEqual(['agent:a-orphan']);

    // --watch --json emits one NDJSON line per refresh
    const watched = await run(['--watch', '1'], true, { maxWatchIterations: 2 });
    expect(watched.code).toBe(0);
    expect(watched.chunks.length).toBe(2);
    expect(watched.chunks[0]!.includes('\n')).toBe(false);
    expect((JSON.parse(watched.chunks[1]!) as { ok: boolean }).ok).toBe(true);
  });

  test('ps without --all hides terminal and serves:system nodes, while --all shows them', async () => {
    const mixedNodes: readonly ProcessNode[] = [
      makeNode({ id: 'agent:live-1', kind: 'agent', serves: 'you', state: 'thinking', projectRoot: '/work/app' }),
      makeNode({ id: 'agent:done-1', kind: 'agent', serves: 'you', state: 'done', projectRoot: '/work/app' }),
      makeNode({ id: 'agent:fail-1', kind: 'agent', serves: 'you', state: 'failed', projectRoot: '/work/app' }),
      makeNode({ id: 'code-index:sys', kind: 'code-index', serves: 'system', state: 'thinking', projectRoot: '/work/app' }),
      makeNode({ id: 'watcher:heartbeat', kind: 'watcher', serves: 'system', state: 'idle' }),
    ];

    const invoke = makeInvoke({ snapshotNodes: mixedNodes, archivedNodes });

    const defaultOut: string[] = [];
    const defaultCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['-q'],
      json: false,
      invoke,
      stdout: (t) => defaultOut.push(t),
      stderr: () => {},
    });
    expect(defaultCode).toBe(0);
    expect(defaultOut.join('\n')).toBe('agent:live-1');

    const allOut: string[] = [];
    const allCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['--all', '-q'],
      json: false,
      invoke,
      stdout: (t) => allOut.push(t),
      stderr: () => {},
    });
    expect(allCode).toBe(0);
    const allIds = allOut.join('\n').split('\n').sort();
    expect(allIds).toEqual([
      'agent:a-done-old',
      'agent:done-1',
      'agent:fail-1',
      'agent:live-1',
      'code-index:sys',
      'watcher:heartbeat',
    ]);
  });

  test('isOrphanedProcessNode and isHungProcessNode match fleet-clean protections', () => {
    const daemonHost = 'workstation';

    // Valid orphan: live user agent, dead same-host positive PID, not detached, no attention
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:ok-orphan',
      kind: 'agent',
      state: 'thinking',
      origin: { program: 'goodvibes', pid: 5555, host: 'workstation', alive: false },
    }), daemonHost)).toBe(true);

    // Rejected orphans:
    // 1. Missing or non-positive PID
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:no-pid',
      kind: 'agent',
      state: 'thinking',
      origin: { program: 'goodvibes', host: 'workstation', alive: false },
    }), daemonHost)).toBe(false);
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:zero-pid',
      kind: 'agent',
      state: 'thinking',
      origin: { program: 'goodvibes', pid: 0, host: 'workstation', alive: false },
    }), daemonHost)).toBe(false);
    // 2. Remote host or missing daemonHost
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:remote',
      kind: 'agent',
      state: 'thinking',
      origin: { program: 'goodvibes', pid: 5555, host: 'laptop', alive: false },
    }), daemonHost)).toBe(false);
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:no-daemon-host',
      kind: 'agent',
      state: 'thinking',
      origin: { program: 'goodvibes', pid: 5555, host: 'workstation', alive: false },
    }), undefined)).toBe(false);
    // 3. Standing kinds & system serves
    for (const kind of ['schedule', 'trigger', 'hook-action', 'watcher', 'observed-external', 'code-index'] as const) {
      expect(isOrphanedProcessNode(makeNode({
        id: `k:${kind}`,
        kind,
        state: 'thinking',
        origin: { program: 'goodvibes', pid: 5555, host: 'workstation', alive: false },
      }), daemonHost)).toBe(false);
    }
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:sys',
      kind: 'agent',
      serves: 'system',
      state: 'thinking',
      origin: { program: 'goodvibes', pid: 5555, host: 'workstation', alive: false },
    }), daemonHost)).toBe(false);
    // 4. Detached flag or detached origin program
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:det',
      kind: 'agent',
      state: 'thinking',
      origin: { program: 'goodvibes', pid: 5555, host: 'workstation', alive: false, detached: true },
    }), daemonHost)).toBe(false);
    for (const program of ['schedule', 'trigger', 'channel', 'daemon', 'work-plan']) {
      expect(isOrphanedProcessNode(makeNode({
        id: `a:prog-${program}`,
        kind: 'agent',
        state: 'thinking',
        origin: { program, pid: 5555, host: 'workstation', alive: false },
      }), daemonHost)).toBe(false);
    }
    // 5. Needs attention or awaiting-approval
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:attn',
      kind: 'agent',
      state: 'thinking',
      needsAttention: { reason: 'input', detail: 'Needs user reply' },
      origin: { program: 'goodvibes', pid: 5555, host: 'workstation', alive: false },
    }), daemonHost)).toBe(false);

    // Valid hung node
    expect(isHungProcessNode(makeNode({
      id: 'a:ok-hung',
      kind: 'agent',
      state: 'stalled',
      origin: { program: 'goodvibes', pid: 1001, host: 'workstation', alive: true },
    }))).toBe(true);

    // Rejected hung nodes:
    expect(isHungProcessNode(makeNode({
      id: 'a:hung-attn',
      kind: 'agent',
      state: 'stalled',
      needsAttention: { reason: 'approval', detail: 'Run tool' },
    }))).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'a:hung-detached',
      kind: 'agent',
      state: 'stalled',
      origin: { program: 'webui', host: 'laptop', detached: true },
    }))).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'a:hung-channel',
      kind: 'agent',
      state: 'stalled',
      origin: { program: 'channel', host: 'workstation' },
    }))).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'w:hung-watcher',
      kind: 'watcher',
      state: 'stalled',
    }))).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'sys:hung',
      kind: 'agent',
      serves: 'system',
      state: 'stalled',
    }))).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'cu:blocked',
      kind: 'contract-unit',
      state: 'stalled',
      raw: { status: 'blocked' },
    }))).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'cg:blocked',
      kind: 'contract-group',
      state: 'stalled',
      raw: { status: 'blocked' },
    }))).toBe(false);
    // Real wire shapes produced by adaptContractGroup / adaptContractUnit:
    expect(isHungProcessNode(makeNode({
      id: 'cg:wire-blocked',
      kind: 'contract-group',
      state: 'stalled',
      raw: { contractId: 'ctr-1', group: { id: 'g1', status: 'blocked' } },
    }))).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'cu:wire-blocked',
      kind: 'contract-unit',
      state: 'stalled',
      raw: { contractId: 'ctr-1', unit: { id: 'u1', status: 'blocked' } },
    }))).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'cu:running-stalled',
      kind: 'contract-unit',
      state: 'stalled',
      raw: { contractId: 'ctr-1', unit: { id: 'u1', status: 'running' } },
    }))).toBe(true);

    // Parent container with a progressing live descendant is NOT hung when allNodes is provided.
    const parentWithActiveChild: readonly ProcessNode[] = [
      makeNode({
        id: 'contract:ctr-active',
        kind: 'contract',
        state: 'stalled',
        stall: { since: 1_000, quietForMs: 600_000 },
      }),
      makeNode({
        id: 'agent:active-worker',
        kind: 'agent',
        parentId: 'contract:ctr-active',
        state: 'thinking',
      }),
    ];
    expect(isHungProcessNode(parentWithActiveChild[0]!, parentWithActiveChild)).toBe(false);

    // Non-killable nodes are excluded from BOTH orphaned and hung classification (fleet.clean parity).
    expect(isOrphanedProcessNode(makeNode({
      id: 'a:unkillable-orphan',
      kind: 'agent',
      state: 'thinking',
      capabilities: { interruptible: false, killable: false, pausable: false, resumable: false, steerable: false },
      origin: { program: 'goodvibes', pid: 5555, host: 'workstation', alive: false },
    }), daemonHost)).toBe(false);
    expect(isHungProcessNode(makeNode({
      id: 'a:unkillable-hung',
      kind: 'agent',
      state: 'stalled',
      capabilities: { interruptible: false, killable: false, pausable: false, resumable: false, steerable: false },
    }))).toBe(false);

    // Child of a detached or scheduled ancestor inherits protection for BOTH orphaned and hung.
    const detachedParentTree: readonly ProcessNode[] = [
      makeNode({
        id: 'contract:detached-root',
        kind: 'contract',
        state: 'thinking',
        origin: { program: 'schedule', pid: 100, host: 'workstation', alive: false, detached: true },
      }),
      makeNode({
        id: 'agent:child-of-detached',
        kind: 'agent',
        parentId: 'contract:detached-root',
        state: 'stalled',
        origin: { program: 'goodvibes', pid: 5555, host: 'workstation', alive: false },
      }),
    ];
    const detachedIdx = buildProcessTreeIndex(detachedParentTree);
    expect(isOrphanedProcessNode(detachedParentTree[1]!, daemonHost, detachedIdx)).toBe(false);
    expect(isHungProcessNode(detachedParentTree[1]!, detachedIdx)).toBe(false);

    // Orphaned parent with a live awaiting-approval or needsAttention descendant is protected.
    const orphanWithApprovalChild: readonly ProcessNode[] = [
      makeNode({
        id: 'contract:orphan-root',
        kind: 'contract',
        state: 'thinking',
        origin: { program: 'goodvibes', pid: 7777, host: 'workstation', alive: false },
      }),
      makeNode({
        id: 'agent:waiting-child',
        kind: 'agent',
        parentId: 'contract:orphan-root',
        state: 'awaiting-approval',
      }),
    ];
    expect(isOrphanedProcessNode(orphanWithApprovalChild[0]!, daemonHost, orphanWithApprovalChild)).toBe(false);
    const orphanWithAttentionChild: readonly ProcessNode[] = [
      makeNode({
        id: 'contract:orphan-root-2',
        kind: 'contract',
        state: 'thinking',
        origin: { program: 'goodvibes', pid: 7778, host: 'workstation', alive: false },
      }),
      makeNode({
        id: 'agent:attn-child',
        kind: 'agent',
        parentId: 'contract:orphan-root-2',
        state: 'thinking',
        needsAttention: { reason: 'input', detail: 'Needs reply' },
      }),
    ];
    expect(isOrphanedProcessNode(orphanWithAttentionChild[0]!, daemonHost, orphanWithAttentionChild)).toBe(false);
  });

  test('ps sanitizes ANSI escape sequences, aligns CJK/emoji by display width, and formats TTY/NDJSON watch cleanly', async () => {
    const ansiEmojiNodes: readonly ProcessNode[] = [
      makeNode({
        id: 'agent:\x1b[31mred-1\x1b[0m',
        kind: 'agent',
        label: '\x1b]52;c;YWJj\x07🚀 日本語タスクタイトルがとても長いテスト文字列で切り詰められる必要があるケース',
        state: 'thinking',
        projectRoot: '/work/\x1b[2Jproj-α',
        origin: { program: 'goodvibes\x1b[32m', pid: 4321, host: 'box\x1b[0m', alive: false },
        currentActivity: { kind: 'tool', text: '\x1b]8;;https://evil.test\x07日本語テスト🚀✨\x1b]8;;\x07', at: 1_700_000_000_000 },
      }),
      makeNode({
        id: 'agent:ascii-2',
        kind: 'agent',
        label: 'Plain ASCII job',
        state: 'thinking',
        projectRoot: '/work/plain',
        origin: { program: 'goodvibes', pid: 4322, host: 'box', alive: true },
        currentActivity: { kind: 'tool', text: 'Running checks', at: 1_700_000_000_000 },
      }),
    ];

    const listOut: string[] = [];
    const listCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['--flat'],
      json: false,
      targetUrl: 'http://127.0.0.1:3421',
      invoke: makeInvoke({ snapshotNodes: ansiEmojiNodes }),
      stdout: (t) => listOut.push(t),
      stderr: () => {},
    });
    expect(listCode).toBe(0);
    const listText = listOut.join('\n');
    expect(listText).not.toContain('\x1b');
    const tableLines = listText.split('\n').slice(1); // skip DAEMON header
    expect(tableLines.length).toBe(3);
    // Column 5 (ORIGIN) starts at the exact same display width across header and both CJK/ASCII rows.
    const colStart = (line: string, token: string): number => getDisplayWidth(line.slice(0, line.indexOf(token)));
    expect(colStart(tableLines[0]!, 'ORIGIN')).toBe(colStart(tableLines[1]!, 'goodvibes:4321@box'));
    expect(colStart(tableLines[0]!, 'ORIGIN')).toBe(colStart(tableLines[2]!, 'goodvibes:4322@box'));

    // inspect also strips all ANSI from daemon fields
    const inspectOut: string[] = [];
    const inspectCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['inspect', 'agent:\x1b[31mred-1\x1b[0m'],
      json: false,
      invoke: makeInvoke({ snapshotNodes: ansiEmojiNodes }),
      stdout: (t) => inspectOut.push(t),
      stderr: () => {},
    });
    expect(inspectCode).toBe(0);
    expect(inspectOut.join('\n')).not.toContain('\x1b');

    // TTY --watch prefixes clear sequence onto frame (single stdout call per tick, no blank first line)
    const watchChunks: string[] = [];
    const watchCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['--watch', '1'],
      json: false,
      isTty: true,
      maxWatchIterations: 2,
      sleep: async () => {},
      invoke: makeInvoke(),
      stdout: (t) => watchChunks.push(t),
      stderr: () => {},
    });
    expect(watchCode).toBe(0);
    expect(watchChunks).toHaveLength(2);
    expect(watchChunks[0]!.startsWith('\x1b[2J\x1b[HDAEMON')).toBe(true);

    // --watch --json emits compact single-line NDJSON on daemonError
    const errChunks: string[] = [];
    const errCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['--watch', '1'],
      json: true,
      maxWatchIterations: 1,
      sleep: async () => {},
      invoke: async () => ({ ok: false, code: 'unreachable', error: 'daemon offline' }),
      stdout: (t) => errChunks.push(t),
      stderr: () => {},
    });
    expect(errCode).toBe(1);
    expect(errChunks).toHaveLength(1);
    expect(errChunks[0]!.includes('\n')).toBe(false);
    expect(JSON.parse(errChunks[0]!) as { ok: boolean; code: string }).toMatchObject({ ok: false, code: 'unreachable' });

    // boardNodeDetail uses warning tone for dead non-detached origin and muted otherwise
    const deadDetail = boardNodeDetail(
      { ref: { type: 'agent', id: 'a1' }, group: 'running', title: 'Job', meta: { short: '', full: '' }, tone: 'quiet', actions: [] },
      { origin: { program: 'goodvibes', pid: 99, host: 'box', alive: false } },
    );
    const deadFromLine = deadDetail.blocks[0]?.kind === 'text' ? deadDetail.blocks[0].lines.find((l) => l.text.startsWith('from  ')) : undefined;
    expect(deadFromLine?.tone).toBe('warning');
    const detachedDetail = boardNodeDetail(
      { ref: { type: 'agent', id: 'a2' }, group: 'running', title: 'Job', meta: { short: '', full: '' }, tone: 'quiet', actions: [] },
      { origin: { program: 'goodvibes', pid: 99, host: 'box', alive: false, detached: true } },
    );
    const detachedFromLine = detachedDetail.blocks[0]?.kind === 'text' ? detachedDetail.blocks[0].lines.find((l) => l.text.startsWith('from  ')) : undefined;
    expect(detachedFromLine?.tone).toBe('muted');
  });

  test('--project handles subtree boundaries, root /, relative paths, and ps clean --project resolution', async () => {
    const projectNodes: readonly ProcessNode[] = [
      makeNode({ id: 'a:root', projectRoot: '/work/repo' }),
      makeNode({ id: 'a:sub', projectRoot: '/work/repo/sub' }),
      makeNode({ id: 'a:sibling', projectRoot: '/work/repo-2' }),
      makeNode({ id: 'a:none' }),
    ];

    const runList = async (args: readonly string[], cwd?: string) => {
      const out: string[] = [];
      const code = await runPsCli({
        program: 'goodvibes-daemon',
        args: [...args, '-q'],
        json: false,
        cwd,
        invoke: makeInvoke({ snapshotNodes: projectNodes }),
        stdout: (t) => out.push(t),
        stderr: () => {},
      });
      return { code, ids: out.join('\n').split('\n').filter(Boolean).sort() };
    };

    // Absolute path matches exact + subtree, NOT sibling prefix '/work/repo-2'
    expect((await runList(['--project', '/work/repo'])).ids).toEqual(['a:root', 'a:sub']);
    // Root '/' matches nodes with projectRoot, NEVER projectless nodes
    expect((await runList(['--project', '/'])).ids).toEqual(['a:root', 'a:sibling', 'a:sub']);
    // Relative './sub' resolves against cwd
    expect((await runList(['--project', './sub'], '/work/repo')).ids).toEqual(['a:sub']);
    // Bare basename matches exact basename only
    expect((await runList(['--project', 'repo'])).ids).toEqual(['a:root']);

    // ps clean --project with relative path resolves locally before invoking fleet.clean
    const cleanCalls: Array<{ methodId: string; input: Record<string, unknown> }> = [];
    const relCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['clean', '--dry-run', '--project', './sub'],
      json: false,
      cwd: '/work/repo',
      invoke: makeInvoke({
        snapshotNodes: projectNodes,
        onCall: (methodId, input) => cleanCalls.push({ methodId, input }),
      }),
      stdout: () => {},
      stderr: () => {},
    });
    expect(relCode).toBe(0);
    expect(cleanCalls.find((c) => c.methodId === 'fleet.clean')?.input['projectRoot']).toBe('/work/repo/sub');

    // ps clean --project with unique basename resolves via fleet.snapshot to exact projectRoot
    cleanCalls.length = 0;
    const baseCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['clean', '--dry-run', '--project', 'repo-2'],
      json: false,
      invoke: makeInvoke({
        snapshotNodes: projectNodes,
        onCall: (methodId, input) => cleanCalls.push({ methodId, input }),
      }),
      stdout: () => {},
      stderr: () => {},
    });
    expect(baseCode).toBe(0);
    expect(cleanCalls.find((c) => c.methodId === 'fleet.clean')?.input['projectRoot']).toBe('/work/repo-2');

    // ps clean --project with unknown basename exits 0 calmly without calling fleet.clean
    cleanCalls.length = 0;
    const missingOut: string[] = [];
    const missingCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['clean', '--dry-run', '--project', 'no-such-repo'],
      json: false,
      invoke: makeInvoke({
        snapshotNodes: projectNodes,
        onCall: (methodId, input) => cleanCalls.push({ methodId, input }),
      }),
      stdout: (t) => missingOut.push(t),
      stderr: () => {},
    });
    expect(missingCode).toBe(0);
    expect(missingOut.join('\n')).toBe("No jobs matched project 'no-such-repo'.");
    expect(cleanCalls.some((c) => c.methodId === 'fleet.clean')).toBe(false);

    // ps clean --project with ambiguous basename exits 1 asking for full path without calling fleet.clean
    cleanCalls.length = 0;
    const ambErr: string[] = [];
    const ambCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['clean', '--dry-run', '--project', 'dup'],
      json: false,
      invoke: makeInvoke({
        snapshotNodes: [
          makeNode({ id: 'a:dup1', projectRoot: '/work/one/dup' }),
          makeNode({ id: 'a:dup2', projectRoot: '/work/two/dup' }),
        ],
        onCall: (methodId, input) => cleanCalls.push({ methodId, input }),
      }),
      stdout: () => {},
      stderr: (t) => ambErr.push(t),
    });
    expect(ambCode).toBe(1);
    expect(ambErr.join('\n')).toContain('ambiguous');
    expect(ambErr.join('\n')).toContain('/work/one/dup');
    expect(ambErr.join('\n')).toContain('/work/two/dup');
    expect(cleanCalls.some((c) => c.methodId === 'fleet.clean')).toBe(false);
  });

  test('--machine workstation excludes origin.host laptop and only falls back to daemonHost when origin.host is absent', async () => {
    const machineNodes: readonly ProcessNode[] = [
      makeNode({ id: 'a:ws', origin: { program: 'goodvibes', pid: 1001, host: 'workstation', alive: true } }),
      makeNode({ id: 'a:laptop', origin: { program: 'webui', host: 'laptop' } }),
      makeNode({ id: 'a:no-origin-host' }),
    ];

    const runMachine = async (host: string) => {
      const out: string[] = [];
      const code = await runPsCli({
        program: 'goodvibes-daemon',
        args: ['--machine', host, '-q'],
        json: false,
        invoke: makeInvoke({ snapshotNodes: machineNodes }),
        stdout: (t) => out.push(t),
        stderr: () => {},
      });
      return { code, ids: out.join('\n').split('\n').filter(Boolean).sort() };
    };

    expect((await runMachine('workstation')).ids).toEqual(['a:no-origin-host', 'a:ws']);
    expect((await runMachine('laptop')).ids).toEqual(['a:laptop']);
  });

  test('ps inspect, ps stop, ps clean, and ps wait behave accurately', async () => {
    const calls: Array<{ methodId: string; input: Record<string, unknown>; explicit?: boolean }> = [];
    const invoke = makeInvoke({
      onCall: (methodId, input, opts) => {
        calls.push({ methodId, input, ...(opts.explicitUserRequest !== undefined ? { explicit: opts.explicitUserRequest } : {}) });
      },
      stopAffected: (id, cascade) => (cascade ? [id, 'agent:a-alpha-child'] : [id]),
    });

    // inspect by unique prefix (live) shows origin + children
    const inspectOut: string[] = [];
    const inspectCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['inspect', 'contract:c-a'],
      json: false,
      invoke,
      stdout: (t) => inspectOut.push(t),
      stderr: () => {},
    });
    expect(inspectCode).toBe(0);
    expect(inspectOut.join('\n')).toContain('Job:       contract:c-alpha1');
    expect(inspectOut.join('\n')).toContain('Origin:    goodvibes:1001@workstation');
    expect(inspectOut.join('\n')).toContain('Children (1):');
    expect(inspectOut.join('\n')).toContain('agent:a-alpha-child');

    // inspect archived fallback
    const archivedOut: string[] = [];
    const archivedCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['inspect', 'agent:a-done'],
      json: false,
      invoke,
      stdout: (t) => archivedOut.push(t),
      stderr: () => {},
    });
    expect(archivedCode).toBe(0);
    expect(archivedOut.join('\n')).toContain('agent:a-done-old');

    // stop refuses ambiguous prefix without calling fleet.stop
    calls.length = 0;
    const ambErr: string[] = [];
    const ambCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['stop', 'agent:a-'],
      json: false,
      invoke,
      stdout: () => {},
      stderr: (t) => ambErr.push(t),
    });
    expect(ambCode).toBe(1);
    expect(ambErr.join('\n')).toContain('ambiguous');
    expect(calls.some((c) => c.methodId === 'fleet.stop')).toBe(false);

    // stop with unique prefix and --no-cascade
    calls.length = 0;
    const stopOut: string[] = [];
    const stopCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['stop', 'contract:c-a', '--no-cascade'],
      json: false,
      invoke,
      stdout: (t) => stopOut.push(t),
      stderr: () => {},
    });
    expect(stopCode).toBe(0);
    expect(stopOut.join('\n')).toContain('Stopped contract:c-alpha1');
    const stopCall = calls.find((c) => c.methodId === 'fleet.stop');
    expect(stopCall?.input).toEqual({ id: 'contract:c-alpha1', cascade: false });
    expect(stopCall?.explicit).toBe(true);

    // clean --dry-run --orphaned --stalled-for 5m
    calls.length = 0;
    const cleanDryOut: string[] = [];
    const cleanDryCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['clean', '--dry-run', '--orphaned', '--stalled-for', '5m'],
      json: false,
      invoke,
      stdout: (t) => cleanDryOut.push(t),
      stderr: () => {},
    });
    expect(cleanDryCode).toBe(0);
    expect(cleanDryOut.join('\n')).toContain('Dry run');
    expect(cleanDryOut.join('\n')).toContain('would-stop');
    const cleanCall = calls.find((c) => c.methodId === 'fleet.clean');
    expect(cleanCall?.input).toEqual({ dryRun: true, orphaned: true, hung: false, stalledForMs: 300_000 });
    expect(cleanCall?.explicit).toBe(false);

    // clean with 0 matches prints calm message
    const emptyCleanOut: string[] = [];
    const emptyCleanCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['clean'],
      json: false,
      invoke: makeInvoke({
        cleanResponse: { dryRun: false, daemonHost: 'workstation', inspected: 3, matched: [], stopped: 0, affected: [], skipped: 0 },
      }),
      stdout: (t) => emptyCleanOut.push(t),
      stderr: () => {},
    });
    expect(emptyCleanCode).toBe(0);
    expect(emptyCleanOut.join('\n')).toBe('No orphaned or hung jobs to clean.');

    // wait: already terminal (done -> exit 0)
    const waitDoneOut: string[] = [];
    const waitDoneCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['wait', 'agent:a-done-old'],
      json: false,
      invoke,
      stdout: (t) => waitDoneOut.push(t),
      stderr: () => {},
    });
    expect(waitDoneCode).toBe(0);
    expect(waitDoneOut.join('\n')).toContain('done');

    // wait: transitions to done on second poll
    let poll = 0;
    const waitPollOut: string[] = [];
    const waitPollCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['wait', 'agent:a-poll'],
      json: false,
      invoke: async <T = unknown>(methodId: string) => {
        if (methodId === 'fleet.snapshot') {
          poll += 1;
          const node = makeNode({ id: 'agent:a-poll', state: poll >= 2 ? 'done' : 'thinking', elapsedMs: poll * 1000 });
          return { ok: true, data: { capturedAt: 1, nodes: [node] } as T };
        }
        return { ok: true, data: { nodes: [] } as T };
      },
      stdout: (t) => waitPollOut.push(t),
      stderr: () => {},
      sleep: async () => {},
    });
    expect(waitPollCode).toBe(0);
    expect(poll).toBe(2);

    // wait: timeout exits 124
    let fakeNow = 10_000;
    const waitTimeoutErr: string[] = [];
    const waitTimeoutCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['wait', 'agent:a-stuck', '--timeout', '5s'],
      json: false,
      invoke: async <T = unknown>(methodId: string) => {
        if (methodId === 'fleet.snapshot') {
          return { ok: true, data: { capturedAt: fakeNow, nodes: [makeNode({ id: 'agent:a-stuck', state: 'thinking' })] } as T };
        }
        return { ok: true, data: { nodes: [] } as T };
      },
      stdout: () => {},
      stderr: (t) => waitTimeoutErr.push(t),
      now: () => fakeNow,
      sleep: async (ms) => { fakeNow += ms; },
      pollIntervalMs: 2_000,
    });
    expect(waitTimeoutCode).toBe(124);
    expect(waitTimeoutErr.join('\n')).toContain('timed out');
  });
});

describe('CLI catalogs, help entries, and daemon status jobs summary', () => {
  test('all three products parse `ps` + subcommands + flags with zero arity conflicts and expose `ps` help', async () => {
    const daemonParserMod: unknown = await import(resolve(REPO_ROOT, 'products/daemon/src/cli/parser.ts'));
    const daemonHelpMod: unknown = await import(resolve(REPO_ROOT, 'products/daemon/src/cli/help.ts'));
    const tuiHelpMod: unknown = await import(resolve(REPO_ROOT, 'products/tui/src/cli/help.ts'));
    const agentParserMod: unknown = await import(resolve(REPO_ROOT, 'products/agent/src/cli/parser.ts'));
    const agentHelpMod: unknown = await import(resolve(REPO_ROOT, 'products/agent/src/cli/help.ts'));

    const daemonParser = daemonParserMod as {
      findCatalogFlagArityConflicts: () => readonly string[];
      parseDaemonCli: (argv: readonly string[]) => { command: string; commandArgs: readonly string[]; flags: { json: boolean }; errors: readonly string[] };
    };
    const daemonHelp = daemonHelpMod as {
      renderDaemonCommandHelp: (cmd: string) => string | null;
      renderGoodVibesDaemonHelp: () => string;
    };
    const tuiHelp = tuiHelpMod as {
      renderGoodVibesCommandHelp: (cmd: string) => string;
      renderGoodVibesHelp: () => string;
    };
    const agentParser = agentParserMod as {
      parseGoodVibesCli: (argv: readonly string[]) => {
        command: string;
        commandArgs: readonly string[];
        flags: { outputFormat: string; hostname?: string; port?: number };
        errors: readonly string[];
      };
    };
    const agentHelp = agentHelpMod as {
      renderGoodVibesCommandHelp: (cmd: string) => string;
      renderGoodVibesHelp: () => string;
      hasGoodVibesCommandHelp: (cmd: string) => boolean;
    };

    // Daemon catalog has zero flag arity conflicts
    expect(daemonParser.findCatalogFlagArityConflicts()).toEqual([]);

    // Daemon CLI parses ps subcommands & flags
    const dList = daemonParser.parseDaemonCli(['ps', '--orphaned', '-q', '--wide', '--json']);
    expect(dList.errors).toEqual([]);
    expect(dList.command).toBe('ps');
    expect(dList.flags.json).toBe(true);
    expect(dList.commandArgs).toEqual(['--orphaned', '-q', '--wide']);

    const dWait = daemonParser.parseDaemonCli(['ps', 'wait', 'agent:abc', '--timeout', '30s']);
    expect(dWait.errors).toEqual([]);
    expect(dWait.command).toBe('ps');
    expect(dWait.commandArgs).toEqual(['wait', 'agent:abc', '--timeout', '30s']);

    const dClean = daemonParser.parseDaemonCli(['ps', 'clean', '--dry-run', '--stalled-for', '5m', '--include-detached']);
    expect(dClean.errors).toEqual([]);
    expect(dClean.command).toBe('ps');

    // TUI CLI parses ps subcommands & flags (including --timeout without colliding with `run --timeout`)
    const tList = parseGoodVibesCli(['ps', 'clean', '--dry-run', '--project', 'my-app', '--json']);
    expect(tList.errors).toEqual([]);
    expect(tList.command).toBe('ps');
    expect(tList.flags.outputFormat).toBe('json');
    expect(tList.commandArgs).toEqual(['clean', '--dry-run', '--project', 'my-app']);

    const tWait = parseGoodVibesCli(['ps', 'wait', 'abc', '--timeout', '30s']);
    expect(tWait.errors).toEqual([]);
    expect(tWait.command).toBe('ps');
    expect(tWait.flags.timeout).toBeUndefined();
    expect(tWait.commandArgs).toEqual(['wait', 'abc', '--timeout', '30s']);

    // Agent CLI parses ps subcommands & flags
    const aList = agentParser.parseGoodVibesCli(['ps', '--hung', '--watch', '2', '--json']);
    expect(aList.errors).toEqual([]);
    expect(aList.command).toBe('ps');
    expect(aList.flags.outputFormat).toBe('json');
    expect(aList.commandArgs).toEqual(['--hung', '--watch', '2']);

    const aWait = agentParser.parseGoodVibesCli(['ps', 'wait', 'abc', '--timeout', '45s']);
    expect(aWait.errors).toEqual([]);
    expect(aWait.command).toBe('ps');
    expect(aWait.commandArgs).toEqual(['wait', 'abc', '--timeout', '45s']);

    // Agent CLI accepts --host/--hostname and --port on `ps` and resolves target URL cleanly
    const aRemote = agentParser.parseGoodVibesCli(['ps', '--host', 'remote.box', '--port', '8420']);
    expect(aRemote.errors).toEqual([]);
    expect(aRemote.command).toBe('ps');
    expect(aRemote.flags.hostname).toBe('remote.box');
    expect(aRemote.flags.port).toBe(8420);

    const agentOverridesMod: unknown = await import(resolve(REPO_ROOT, 'products/agent/src/cli/config-overrides.ts'));
    const { applyRuntimeCommandEndpointFlagOverrides } = agentOverridesMod as {
      applyRuntimeCommandEndpointFlagOverrides: (
        configManager: { get: (key: string) => unknown; setRuntimeOverride: (key: string, value: unknown) => void },
        command: string,
        flags: { hostname?: string; port?: number },
      ) => readonly string[];
    };
    const overrides = new Map<string, unknown>();
    const fakeCfg = {
      get: (key: string) => overrides.get(key),
      setRuntimeOverride: (key: string, value: unknown) => { overrides.set(key, value); },
    };
    // Schemeless remote hosts MUST be refused so bearer tokens are never silently sent in cleartext.
    const bareRemoteErrs = applyRuntimeCommandEndpointFlagOverrides(fakeCfg, 'ps', { hostname: '10.0.0.7' });
    expect(bareRemoteErrs.length).toBeGreaterThan(0);
    expect(bareRemoteErrs[0]).toContain('https://10.0.0.7:3421');
    expect(overrides.get('daemon.connectedHost.url')).toBeUndefined();
    const bareNamedRemoteErrs = applyRuntimeCommandEndpointFlagOverrides(fakeCfg, 'ps', { hostname: 'remote.box', port: 8420 });
    expect(bareNamedRemoteErrs.length).toBeGreaterThan(0);
    expect(bareNamedRemoteErrs[0]).toContain('https://remote.box:8420');
    expect(overrides.get('daemon.connectedHost.url')).toBeUndefined();
    // Explicit scheme on remote hosts and schemeless local hosts still resolve cleanly.
    expect(applyRuntimeCommandEndpointFlagOverrides(fakeCfg, 'ps', { hostname: 'http://remote.box', port: 8420 })).toEqual([]);
    expect(overrides.get('daemon.connectedHost.url')).toBe('http://remote.box:8420');
    overrides.clear();
    expect(applyRuntimeCommandEndpointFlagOverrides(fakeCfg, 'ps', { hostname: 'https://remote.box', port: 8420 })).toEqual([]);
    expect(overrides.get('daemon.connectedHost.url')).toBe('https://remote.box:8420');
    overrides.clear();
    expect(applyRuntimeCommandEndpointFlagOverrides(fakeCfg, 'ps', { hostname: '127.0.0.1', port: 8420 })).toEqual([]);
    expect(overrides.get('daemon.connectedHost.url')).toBe('http://127.0.0.1:8420');
    overrides.clear();
    expect(applyRuntimeCommandEndpointFlagOverrides(fakeCfg, 'ps', { port: 9421 })).toEqual([]);
    expect(overrides.get('daemon.connectedHost.url')).toBe('http://127.0.0.1:9421');
    expect(applyRuntimeCommandEndpointFlagOverrides(fakeCfg, 'ps', { hostname: 'https://remote.box:9000', port: 8420 }).length).toBeGreaterThan(0);

    // Help entries exist in all 3 products, document --host/--port on ps, and Agent `find` help is not aliased to `search`.
    expect(daemonHelp.renderDaemonCommandHelp('ps')).toContain('ps clean');
    expect(daemonHelp.renderGoodVibesDaemonHelp()).toContain('ps');
    expect(tuiHelp.renderGoodVibesCommandHelp('ps')).toContain('ps clean');
    expect(tuiHelp.renderGoodVibesCommandHelp('ps')).toContain('--host <host>');
    expect(tuiHelp.renderGoodVibesCommandHelp('ps')).toContain('--port <port>');
    expect(tuiHelp.renderGoodVibesHelp()).toContain('ps');
    expect(agentHelp.hasGoodVibesCommandHelp('ps')).toBe(true);
    expect(agentHelp.renderGoodVibesCommandHelp('ps')).toContain('ps clean');
    expect(agentHelp.renderGoodVibesCommandHelp('ps')).toContain('--host <host>');
    expect(agentHelp.renderGoodVibesCommandHelp('ps')).toContain('--port <port>');
    expect(agentHelp.renderGoodVibesHelp()).toContain('ps');
    expect(agentHelp.renderGoodVibesCommandHelp('find')).not.toBe(agentHelp.renderGoodVibesCommandHelp('search'));

    // Agent help exposes `help` and `version` topics, and both TUI & Agent document `plugin install git:<url>[@ref] [--yes]`.
    expect(agentHelp.hasGoodVibesCommandHelp('help')).toBe(true);
    expect(agentHelp.hasGoodVibesCommandHelp('version')).toBe(true);
    expect(agentHelp.renderGoodVibesCommandHelp('help')).toContain('help [command]');
    expect(agentHelp.renderGoodVibesCommandHelp('version')).toContain('Print the version.');
    expect(agentHelp.renderGoodVibesCommandHelp('plugin')).toContain('plugin install git:<url>[@ref] [--yes]');
    expect(tuiHelp.renderGoodVibesCommandHelp('plugin')).toContain('plugin install git:<url>[@ref] [--yes]');

    // resolveRemoteDaemonTarget refuses explicit empty/whitespace --host instead of falling back to local daemon.
    const emptyHostCfg = {
      get: (key: string): unknown => {
        if (key === 'controlPlane.host') return '127.0.0.1';
        if (key === 'controlPlane.port') return 3421;
        return undefined;
      },
    } as Parameters<typeof resolveRemoteDaemonTarget>[0]['configManager'];
    for (const emptyHost of ['', '   ']) {
      const refused = resolveRemoteDaemonTarget({
        flags: { host: emptyHost },
        configManager: emptyHostCfg,
        daemonHomeDir: '/tmp/no-daemon-home',
        readToken: () => 'local-operator-token',
      });
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.code).toBe('invalid-host');
        expect(refused.error).toContain('--host requires a non-empty host name');
      }
    }
    // Control: omitting --host (undefined) still resolves the local daemon target cleanly.
    const omittedHost = resolveRemoteDaemonTarget({
      flags: {},
      configManager: emptyHostCfg,
      daemonHomeDir: '/tmp/no-daemon-home',
      readToken: () => 'local-operator-token',
    });
    expect(omittedHost.ok).toBe(true);
    if (omittedHost.ok) {
      expect(omittedHost.target.baseUrl).toBe('http://127.0.0.1:3421');
      expect(omittedHost.target.isLocal).toBe(true);
    }

    // TUI entrypoint must NOT route `ps` into `isDiagnostic` -> `runStatusCommand`
    const tuiEntrypoint = readFileSync(resolve(REPO_ROOT, 'products/tui/src/cli/entrypoint.ts'), 'utf8');
    const isDiagLine = tuiEntrypoint.split('\n').find((line) => line.includes('const isDiagnostic ='));
    expect(isDiagLine).toBeDefined();
    expect(isDiagLine).not.toContain("'ps'");
    expect(tuiEntrypoint).toContain("const skipGitignore = cli.command === 'run' || cli.command === 'ps' || isDiagnostic;");
    expect(tuiEntrypoint).toContain("if (cli.command === 'ps')");
  });

  test('goodvibes-daemon status renders one-line jobs summary and JSON jobs object', async () => {
    const statusMod: unknown = await import(resolve(REPO_ROOT, 'products/daemon/src/daemon/status-command.ts'));
    const { runStatusCommand } = statusMod as {
      runStatusCommand: (input: {
        configManager: { get: (key: string) => unknown };
        daemonHomeDir: string;
        controlPlaneConfigDir: string;
        fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
        readToken: () => string;
        flags: { host: undefined; port: undefined; token: undefined; json: boolean };
      }) => Promise<{ exitCode: number; lines: readonly string[] }>;
    };

    const configManager = {
      get: (key: string): unknown => {
        if (key === 'controlPlane.host') return '127.0.0.1';
        if (key === 'controlPlane.port') return 3421;
        return undefined;
      },
    };

    const fakeFetch = async (url: string): Promise<Response> => {
      if (url.endsWith('/status')) return new Response(JSON.stringify({ status: 'running', version: '3.9.3' }), { status: 200 });
      if (url.endsWith('/api/health')) return new Response(JSON.stringify({ overall: 'healthy' }), { status: 200 });
      if (url.endsWith('/api/channels/status')) return new Response(JSON.stringify({ channels: [] }), { status: 200 });
      if (url.endsWith('/api/cluster/status')) return new Response(JSON.stringify({ ok: true, data: { membership: 'no-group' } }), { status: 200 });
      if (url.includes('sessions.hosted.list')) return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
      if (url.includes('fleet.snapshot')) {
        return new Response(JSON.stringify({
          capturedAt: 1,
          daemon: { host: 'workstation', pid: 4242, version: '3.9.3', startedAt: 1 },
          nodes: [
            makeNode({ id: 'n1', kind: 'agent', serves: 'you', state: 'thinking', origin: { program: 'goodvibes', pid: 1001, host: 'workstation', alive: true } }),
            makeNode({ id: 'n2', kind: 'agent', serves: 'you', state: 'stalled', origin: { program: 'goodvibes', pid: 1002, host: 'workstation', alive: true } }),
            makeNode({ id: 'n3', kind: 'agent', serves: 'you', state: 'thinking', origin: { program: 'goodvibes', pid: 2222, host: 'workstation', alive: false } }),
            makeNode({ id: 'n4-detached', kind: 'agent', serves: 'you', state: 'stalled', origin: { program: 'webui', host: 'laptop', detached: true } }),
            makeNode({ id: 'n5-remote', kind: 'agent', serves: 'you', state: 'thinking', origin: { program: 'goodvibes', pid: 3333, host: 'laptop', alive: false } }),
            // Wire-shaped dependency-blocked contract group & unit MUST NOT be counted as hung:
            makeNode({ id: 'group:c1:g1', kind: 'contract-group', serves: 'you', state: 'stalled', raw: { contractId: 'c1', group: { status: 'blocked' } } }),
            makeNode({ id: 'unit:c1:u1', kind: 'contract-unit', serves: 'you', state: 'stalled', raw: { contractId: 'c1', unit: { status: 'blocked' } } }),
            // Stalled parent contract with actively progressing child MUST NOT be counted as hung:
            makeNode({ id: 'contract:c-live', kind: 'contract', serves: 'you', state: 'stalled', stall: { since: 1, quietForMs: 600_000 } }),
            makeNode({ id: 'agent:c-live-worker', kind: 'agent', parentId: 'contract:c-live', serves: 'you', state: 'thinking' }),
            makeNode({ id: 'sys', kind: 'code-index', serves: 'system', state: 'idle' }),
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    };

    const prose = await runStatusCommand({
      configManager,
      daemonHomeDir: '/tmp/no-daemon-home',
      controlPlaneConfigDir: '/tmp/no-cp-dir',
      fetchImpl: fakeFetch,
      readToken: () => 'test-operator-token',
      flags: { host: undefined, port: undefined, token: undefined, json: false },
    });
    expect(prose.exitCode).toBe(0);
    expect(prose.lines.join('\n')).toContain("jobs:     9 running (1 hung, 1 orphaned) — run 'goodvibes-daemon ps'");

    const jsonRes = await runStatusCommand({
      configManager,
      daemonHomeDir: '/tmp/no-daemon-home',
      controlPlaneConfigDir: '/tmp/no-cp-dir',
      fetchImpl: fakeFetch,
      readToken: () => 'test-operator-token',
      flags: { host: undefined, port: undefined, token: undefined, json: true },
    });
    expect(jsonRes.exitCode).toBe(0);
    const parsed = JSON.parse(jsonRes.lines.join('\n')) as { ok: boolean; data: { jobs: { running: number; hung: number; orphaned: number; total: number } } };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.jobs).toEqual({ running: 9, hung: 1, orphaned: 1, total: 9 });

    // ps --hung excludes wire-shaped blocked contract nodes AND parent contracts with active children:
    const hungOut: string[] = [];
    const hungCode = await runPsCli({
      program: 'goodvibes-daemon',
      args: ['--hung', '-q'],
      json: false,
      invoke: async <T = unknown>(methodId: string) => {
        if (methodId === 'fleet.snapshot') {
          return {
            ok: true,
            data: {
              capturedAt: 1_000_000,
              daemon: SAMPLE_DAEMON,
              nodes: [
                makeNode({ id: 'group:c1:g1', kind: 'contract-group', state: 'stalled', raw: { contractId: 'c1', group: { status: 'blocked' } } }),
                makeNode({ id: 'unit:c1:u1', kind: 'contract-unit', state: 'stalled', raw: { contractId: 'c1', unit: { status: 'blocked' } } }),
                makeNode({ id: 'contract:c-live', kind: 'contract', state: 'stalled', stall: { since: 1, quietForMs: 600_000 } }),
                makeNode({ id: 'agent:c-live-worker', kind: 'agent', parentId: 'contract:c-live', state: 'thinking' }),
                makeNode({ id: 'agent:truly-hung', kind: 'agent', state: 'stalled' }),
              ],
            } as T,
          };
        }
        return { ok: true, data: { nodes: [] } as T };
      },
      stdout: (line) => hungOut.push(line),
      stderr: () => {},
    });
    expect(hungCode).toBe(0);
    expect(hungOut.join('\n')).toBe('agent:truly-hung');

    // runPsCommand forwards cwd into runPsCli for relative `--project ./sub` resolution:
    const psCmdMod: unknown = await import(resolve(REPO_ROOT, 'products/daemon/src/daemon/ps-command.ts'));
    const { runPsCommand } = psCmdMod as {
      runPsCommand: (input: {
        configManager: { get: (key: string) => unknown };
        daemonHomeDir: string;
        controlPlaneConfigDir: string;
        fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
        readToken: () => string;
        flags: { host: undefined; port: undefined; token: undefined; json: boolean };
        args: readonly string[];
        stdout: (line: string) => void;
        stderr: (line: string) => void;
        cwd?: string;
      }) => Promise<number>;
    };
    const psOut: string[] = [];
    const psExit = await runPsCommand({
      configManager,
      daemonHomeDir: '/tmp/no-daemon-home',
      controlPlaneConfigDir: '/tmp/no-cp-dir',
      readToken: () => 'test-operator-token',
      flags: { host: undefined, port: undefined, token: undefined, json: false },
      args: ['--project', './sub', '-q'],
      cwd: '/work/custom-base',
      stdout: (line) => psOut.push(line),
      stderr: () => {},
      fetchImpl: async () => new Response(JSON.stringify({
        capturedAt: 1,
        daemon: SAMPLE_DAEMON,
        nodes: [
          makeNode({ id: 'a:match', projectRoot: '/work/custom-base/sub' }),
          makeNode({ id: 'a:other', projectRoot: '/work/elsewhere/sub' }),
        ],
      }), { status: 200 }),
    });
    expect(psExit).toBe(0);
    expect(psOut.join('\n')).toBe('a:match');
  });

  test('callDaemonVerb distinguishes caller abort from timeout and removes its abort listener on settle', async () => {
    const target = {
      baseUrl: 'http://127.0.0.1:3421',
      token: 'test-token',
      isLocal: true,
    } as const;

    // 1. Caller abort reports 'request cancelled' rather than 'no answer within 0s' (even with timeoutMs: 0).
    const controller = new AbortController();
    const cancelledOutcome = await callDaemonVerb(
      target,
      '/api/test',
      { method: 'GET', timeoutMs: 0, signal: controller.signal },
      () => {
        queueMicrotask(() => controller.abort());
        return new Promise<Response>(() => {});
      },
    );
    expect(cancelledOutcome.ok).toBe(false);
    if (!cancelledOutcome.ok) {
      expect(cancelledOutcome.code).toBe('unreachable');
      expect(cancelledOutcome.fix).toContain('request cancelled');
      expect(cancelledOutcome.fix).not.toContain('no answer within');
    }

    // 2. Successful response detaches the abort listener from a long-lived caller signal.
    const reusable = new AbortController();
    let added = 0;
    let removed = 0;
    const origAdd = reusable.signal.addEventListener.bind(reusable.signal);
    const origRemove = reusable.signal.removeEventListener.bind(reusable.signal);
    reusable.signal.addEventListener = ((...args: Parameters<AbortSignal['addEventListener']>) => {
      added += 1;
      return origAdd(...args);
    }) as AbortSignal['addEventListener'];
    reusable.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
      removed += 1;
      return origRemove(...args);
    }) as AbortSignal['removeEventListener'];

    const okOutcome = await callDaemonVerb<{ ready: boolean }>(
      target,
      '/api/test',
      { method: 'GET', timeoutMs: 0, signal: reusable.signal },
      async () => new Response(JSON.stringify({ ok: true, data: { ready: true } }), { status: 200 }),
    );
    expect(okOutcome).toEqual({ ok: true, data: { ready: true } });
    expect(added).toBe(1);
    expect(removed).toBe(1);
  });

  test('ps --watch returns exit code 130 when interrupted by signal and 0 on bounded completion', async () => {
    const snapshot: PsSnapshotResponse = {
      capturedAt: 1_700_000_050_000,
      daemon: SAMPLE_DAEMON,
      nodes: [makeNode({ id: 'agent:a-watch', state: 'thinking' })],
    };
    const invoke: PsDaemonInvoke = async <T = unknown>() => ({ ok: true as const, data: snapshot as T });

    const abortController = new AbortController();
    const abortedExit = await runPsCli({
      program: 'goodvibes',
      args: ['--watch'],
      json: false,
      invoke,
      stdout: () => {},
      stderr: () => {},
      signal: abortController.signal,
      sleep: async () => { abortController.abort(); },
    });
    expect(abortedExit).toBe(130);

    // Control: bounded watch run that completes without abort still exits 0.
    const completedExit = await runPsCli({
      program: 'goodvibes',
      args: ['--watch'],
      json: false,
      invoke,
      stdout: () => {},
      stderr: () => {},
      maxWatchIterations: 1,
      sleep: async () => {},
    });
    expect(completedExit).toBe(0);
  });

  test('engine CLI handlers respect the -- literal boundary across secrets, plugin bundles, capability, ps, and support-bundle', async () => {
    // 1. cli-secrets-command: `-- --plaintext` stores the literal value securely instead of downgrading medium.
    const stored: Array<{ key: string; value: string; scope?: string; medium?: string }> = [];
    const { runSecrets } = createCliSecretsCommand({
      createSecrets: () => ({
        get: async () => null,
        set: async (key, value, opts) => { stored.push({ key, value, ...(opts?.scope ? { scope: opts.scope } : {}), ...(opts?.medium ? { medium: opts.medium } : {}) }); },
        deleteWithReceipt: async () => [],
        inspect: async () => ({
          policy: 'preferred_secure',
          secureAvailable: true,
          storedKeys: 0,
          envBackedKeys: 0,
          secureKeys: 0,
          plaintextKeys: 0,
          warnings: [],
          locations: [],
        }),
        listDetailed: async () => [],
      }),
      binary: () => 'goodvibes',
      inline: true,
      writeScope: (_key, requested) => requested,
      deleteScope: (_key, requested) => requested,
      relocation: () => [],
    });
    const secretSet = await runSecrets({
      cli: { commandArgs: ['set', 'API_KEY', '--plaintext'], literalArgs: ['--plaintext'], flags: {} },
    });
    expect(secretSet.exitCode).toBe(0);
    expect(stored).toEqual([{ key: 'API_KEY', value: '--plaintext', scope: 'project', medium: 'secure' }]);
    const secretLeadingDash = await runSecrets({
      cli: { commandArgs: ['set', 'API_KEY', 'val'], literalArgs: ['set', 'API_KEY', 'val'], flags: {} },
    });
    expect(secretLeadingDash.exitCode).toBe(2);

    // 2. plugin-bundles-command: tokens after `--` are never parsed as --sha256/--ref options, and options before subcommand route cleanly.
    const bundleRes = await handlePluginBundlesCommand(
      { cli: { flags: {} }, workingDirectory: '/tmp', homeDirectory: '/tmp' },
      ['install', '--sha256', 'a'.repeat(64), '--', '--ref'],
      { binary: 'goodvibes', confirmed: false },
    );
    expect(bundleRes.exitCode).toBe(1);
    expect(bundleRes.output).toContain("'--ref'");

    const bundleOptsBefore = await handlePluginBundlesCommand(
      { cli: { flags: {} }, workingDirectory: '/tmp', homeDirectory: '/tmp' },
      ['--yes', '--sha256', 'a'.repeat(64), '--ref', 'main', 'install', 'missing-bundle.json'],
      { binary: 'goodvibes', confirmed: false },
    );
    expect(bundleOptsBefore.exitCode).toBe(1);
    expect(bundleOptsBefore.output).toContain("'missing-bundle.json'");

    const bundleLeadingDash = await handlePluginBundlesCommand(
      { cli: { flags: {} }, workingDirectory: '/tmp', homeDirectory: '/tmp' },
      ['--sha256', 'a'.repeat(64), '--', 'install', 'missing-bundle.json'],
      { binary: 'goodvibes', confirmed: false },
    );
    expect(bundleLeadingDash.exitCode).toBe(2);

    // 3. capability-cli: `find -- --flag` treats `--flag` as search text; `do` stops option parsing at `--`.
    const capCalls: Array<{ methodId: string; input: Record<string, unknown> }> = [];
    const capInvoke = async (methodId: string, input: Record<string, unknown>) => {
      capCalls.push({ methodId, input });
      return { ok: true as const, data: { group: 'core', groupChosenBy: 'match', capabilities: [] } };
    };
    expect(await runCapabilityCli({
      program: 'goodvibes', verb: 'find', args: ['--', '--flag', 'query'], json: false,
      invoke: capInvoke, workingDirectory: '/tmp', stdout: () => {}, stderr: () => {},
    })).toBe(0);
    expect(capCalls[0]?.input).toEqual({ need: '--flag query' });
    expect(await runCapabilityCli({
      program: 'goodvibes', verb: 'find', args: ['--flag', 'query'], json: false,
      invoke: capInvoke, workingDirectory: '/tmp', stdout: () => {}, stderr: () => {},
    })).toBe(2);
    expect(await runCapabilityCli({
      program: 'goodvibes', verb: 'do', args: ['my.cap', '--', '--input', 'k=v'], json: false,
      invoke: capInvoke, workingDirectory: '/tmp', stdout: () => {}, stderr: () => {},
    })).toBe(2);

    // 4. ps-cli: inspect/stop/wait treat tokens after `--` as literal ids; list/clean refuse args after `--`.
    const dashSnapshot: PsSnapshotResponse = {
      capturedAt: 1_700_000_060_000,
      daemon: SAMPLE_DAEMON,
      nodes: [makeNode({ id: '-job-1', state: 'done' }), makeNode({ id: '--no-cascade', state: 'thinking' })],
    };
    const stoppedBodies: Record<string, unknown>[] = [];
    const psInvoke: PsDaemonInvoke = async <T = unknown>(methodId: string, body: Record<string, unknown>) => {
      if (methodId === 'fleet.stop') {
        stoppedBodies.push(body);
        return { ok: true as const, data: { affected: [String(body.id)] } as T };
      }
      return { ok: true as const, data: dashSnapshot as T };
    };
    expect(await runPsCli({ program: 'goodvibes', args: ['inspect', '--', '-job-1'], json: false, invoke: psInvoke, stdout: () => {}, stderr: () => {} })).toBe(0);
    expect(await runPsCli({ program: 'goodvibes', args: ['stop', '--', '--no-cascade'], json: false, invoke: psInvoke, stdout: () => {}, stderr: () => {} })).toBe(0);
    expect(stoppedBodies).toEqual([{ id: '--no-cascade', cascade: true }]);
    expect(await runPsCli({ program: 'goodvibes', args: ['wait', '--', '-job-1'], json: false, invoke: psInvoke, stdout: () => {}, stderr: () => {} })).toBe(0);
    expect(await runPsCli({ program: 'goodvibes', args: ['list', '--', '--all'], json: false, invoke: psInvoke, stdout: () => {}, stderr: () => {} })).toBe(2);
    expect(await runPsCli({ program: 'goodvibes', args: ['clean', '--', '--dry-run'], json: false, invoke: psInvoke, stdout: () => {}, stderr: () => {} })).toBe(2);

    // 5. support-bundle-cli: dash-prefixed path retry hint places `--` before path, and failed inspect emits no empty stdout line.
    const stdoutLines: string[] = [];
    const stubConfig = { get: () => undefined } as unknown as ConfigManager;
    const previewCode = await runSupportBundleCli({
      binary: 'goodvibes', command: 'support-bundle', caller: 'tui',
      args: ['import', '--', '-dash-bundle.json'], json: false, yes: false,
      invoke: async () => ({ ok: true, data: { text: 'Preview ok' } }),
      configManager: stubConfig, workingDirectory: '/tmp',
      stdout: (line) => stdoutLines.push(line), stderr: () => {},
    });
    expect(previewCode).toBe(2);
    expect(stdoutLines.join('\n')).toContain('goodvibes support-bundle import --yes -- -dash-bundle.json');

    const failedStdout: string[] = [];
    const failedCode = await runSupportBundleCli({
      binary: 'goodvibes', command: 'support-bundle', caller: 'tui',
      args: ['import', 'missing.json'], json: false, yes: false,
      invoke: async () => ({ ok: false, code: 'refused', error: 'missing file', fix: '' }),
      configManager: stubConfig, workingDirectory: '/tmp',
      stdout: (line) => failedStdout.push(line), stderr: () => {},
    });
    expect(failedCode).toBe(1);
    expect(failedStdout).toEqual([]);

    // 6. R12: options-before-subcommand in secrets, support-bundle, and ps (preserving bare/flag-only ps -> list).
    stored.length = 0;
    const deletedKeys: Array<{ key: string; scope: string | undefined }> = [];
    const { runSecrets: runSecretsR12 } = createCliSecretsCommand({
      createSecrets: () => ({
        get: async () => null,
        set: async (key, value, opts) => {
          stored.push({ key, value, scope: opts?.scope ?? 'project', medium: opts?.medium ?? 'secure' });
        },
        deleteWithReceipt: async (key, opts) => {
          deletedKeys.push({ key, scope: opts?.scope });
          const scope = opts?.scope ?? 'project';
          return [{ scope, medium: 'secure', source: `${scope}-secure` as const }];
        },
        inspect: async () => ({
          policy: 'preferred_secure',
          secureAvailable: true,
          storedKeys: 0,
          envBackedKeys: 0,
          secureKeys: 0,
          plaintextKeys: 0,
          warnings: [],
          locations: [],
        }),
        listDetailed: async () => [],
      }),
      binary: () => 'goodvibes',
      inline: true,
      writeScope: (_key, requested) => requested,
      deleteScope: (_key, requested) => requested,
      relocation: () => [],
      readStdin: async () => 'from-stdin',
    });
    expect((await runSecretsR12({ cli: { commandArgs: ['--user', 'set', 'K', 'V'], flags: {} } })).exitCode).toBe(0);
    expect((await runSecretsR12({ cli: { commandArgs: ['--stdin', 'set', 'K2'], flags: {} } })).exitCode).toBe(0);
    expect((await runSecretsR12({ cli: { commandArgs: ['--project', 'delete', 'K'], flags: {} } })).exitCode).toBe(0);
    expect((await runSecretsR12({ cli: { commandArgs: ['--user'], flags: {} } })).exitCode).toBe(2);
    expect(stored).toEqual([
      { key: 'K', value: 'V', scope: 'user', medium: 'secure' },
      { key: 'K2', value: 'from-stdin', scope: 'project', medium: 'secure' },
    ]);
    expect(deletedKeys).toEqual([{ key: 'K', scope: 'project' }]);

    const bundleCalls: Array<{ methodId: string; input: Record<string, unknown> }> = [];
    const bundleInvoke = async (methodId: string, input: Record<string, unknown>) => {
      bundleCalls.push({ methodId, input });
      return { ok: true as const, data: { text: 'Imported ok' } };
    };
    expect(await runSupportBundleCli({
      binary: 'goodvibes-agent', command: 'bundle', caller: 'agent',
      args: ['--yes', '--include-security', 'import', 'f.json'], json: false, yes: false,
      invoke: bundleInvoke, configManager: stubConfig, workingDirectory: '/tmp',
      stdout: () => {}, stderr: () => {},
    })).toBe(0);
    expect(bundleCalls[0]?.input).toMatchObject({ id: 'bundle.import', inputs: { path: 'f.json', security: 'yes' } });
    expect(await runSupportBundleCli({
      binary: 'goodvibes', command: 'support-bundle', caller: 'tui',
      args: ['--include-security', '--', 'import', 'f.json'], json: false, yes: false,
      invoke: bundleInvoke, configManager: stubConfig, workingDirectory: '/tmp',
      stdout: () => {}, stderr: () => {},
    })).toBe(2);

    const psCalls: Array<{ methodId: string; body: Record<string, unknown> }> = [];
    const psOrderInvoke: PsDaemonInvoke = async <T = unknown>(methodId: string, body: Record<string, unknown>) => {
      psCalls.push({ methodId, body });
      if (methodId === 'fleet.clean') {
        return {
          ok: true as const,
          data: { dryRun: Boolean(body.dryRun), daemonHost: 'workstation', inspected: 1, matched: [], stopped: 0, affected: [], skipped: 0 } as T,
        };
      }
      if (methodId === 'fleet.stop') {
        return { ok: true as const, data: { affected: [String(body.id)] } as T };
      }
      return { ok: true as const, data: dashSnapshot as T };
    };
    expect(await runPsCli({ program: 'goodvibes', args: ['--dry-run', '--orphaned', 'clean'], json: false, invoke: psOrderInvoke, stdout: () => {}, stderr: () => {} })).toBe(0);
    expect(psCalls.at(-1)).toEqual({ methodId: 'fleet.clean', body: { dryRun: true, orphaned: true, hung: false } });

    expect(await runPsCli({ program: 'goodvibes', args: ['--no-cascade', 'stop', '--', '--no-cascade'], json: false, invoke: psOrderInvoke, stdout: () => {}, stderr: () => {} })).toBe(0);
    expect(psCalls.at(-1)).toEqual({ methodId: 'fleet.stop', body: { id: '--no-cascade', cascade: false } });

    expect(await runPsCli({ program: 'goodvibes', args: ['--timeout', '30s', 'wait', '--', '-job-1'], json: false, invoke: psOrderInvoke, stdout: () => {}, stderr: () => {} })).toBe(0);
    // Control: flag-only `ps --all` and `ps --project clean` still route to runPsList.
    psCalls.length = 0;
    expect(await runPsCli({ program: 'goodvibes', args: ['--all'], json: false, invoke: psOrderInvoke, stdout: () => {}, stderr: () => {} })).toBe(0);
    expect(psCalls.some((c) => c.methodId === 'fleet.snapshot')).toBe(true);
    expect(psCalls.some((c) => c.methodId === 'fleet.clean')).toBe(false);
    psCalls.length = 0;
    expect(await runPsCli({ program: 'goodvibes', args: ['--project', 'clean'], json: false, invoke: psOrderInvoke, stdout: () => {}, stderr: () => {} })).toBe(0);
    expect(psCalls.some((c) => c.methodId === 'fleet.snapshot')).toBe(true);
    expect(psCalls.some((c) => c.methodId === 'fleet.clean')).toBe(false);
  });

  test('R15: plugin-bundles, plugin-git-install, cli-config-overrides pair, and support-bundle strict CLI validation', async () => {
    // 1. Finding 2: plugin-bundles refuses unknown flags, duplicates, missing values, inapplicable flags, and excess positionals.
    const bundleRuntime = { cli: { flags: { outputFormat: 'json' } }, workingDirectory: '/tmp', homeDirectory: '/tmp' };
    for (const badBundleArgs of [
      ['list', '--bogus'],
      ['list', '--yes'],
      ['list', '--sha256', 'a'.repeat(64)],
      ['list', '--ref', 'main'],
      ['list', 'extra'],
      ['browse', 'index.json', 'extra'],
      ['browse', 'index.json', '--yes'],
      ['browse', 'index.json', '--ref', 'main'],
      ['uninstall', 'id-1', 'extra'],
      ['uninstall', 'id-1', '--yes'],
      ['install', 'a.json', 'b.json', '--sha256', 'a'.repeat(64)],
      ['install', 'a.json', '--sha256'],
      ['install', 'a.json', '--sha256='],
      ['install', 'a.json', '--sha256', 'a'.repeat(64), '--sha256', 'b'.repeat(64)],
      ['install', 'a.json', '--sha256', 'a'.repeat(64), '--ref'],
      ['install', 'a.json', '--sha256', 'a'.repeat(64), '--ref', 'v1', '--ref', 'v2'],
      ['install', 'a.json', '--sha256', 'a'.repeat(64), '--bogus'],
    ]) {
      const res = await handlePluginBundlesCommand(bundleRuntime, badBundleArgs, { binary: 'goodvibes', confirmed: false });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.output)).toMatchObject({ ok: false, code: 'usage' });
    }

    // plugin-git-install refuses conflicting @ref + --ref and invalid --ref.
    const conflict = installPluginFromGitSpec({
      spec: 'git:https://example.invalid/repo.git@v1',
      ref: 'v2',
      binary: 'goodvibes',
      confirmed: false,
      json: true,
    });
    expect(conflict.exitCode).toBe(2);
    expect(JSON.parse(conflict.output)).toMatchObject({ ok: false, code: 'conflicting_ref' });

    const invalidRef = installPluginFromGitSpec({
      spec: 'git:https://example.invalid/repo.git',
      ref: '../bad',
      binary: 'goodvibes',
      confirmed: false,
      json: true,
    });
    expect(invalidRef.exitCode).toBe(2);
    expect(JSON.parse(invalidRef.output)).toMatchObject({ ok: false, code: 'invalid_ref' });

    // 2. Finding 3: engine cli-config-overrides does NOT write controlPlane.* for `pair` (still writes for `control-plane` / `serve`).
    const written = new Map<string, unknown>();
    const fakeCfg = {
      get: (key: string) => written.get(key),
      setRuntimeOverride: (key: string, value: unknown) => { written.set(key, value); },
    } as unknown as ConfigManager;
    expect(applyTuiEndpointOverrides(fakeCfg, 'pair', { hostname: '10.0.0.7', port: 8420 })).toEqual([]);
    expect(written.size).toBe(0);
    expect(applyTuiEndpointOverrides(fakeCfg, 'serve', { hostname: '127.0.0.1', port: 8420 })).toEqual([]);
    expect(written.get('controlPlane.port')).toBe(8420);

    // 3. Finding 4: support-bundle-cli rejects unknown/inapplicable flags and excess positionals with exit 2 before calling daemon.
    const sbCalls: string[] = [];
    const sbInvoke = async (methodId: string) => {
      sbCalls.push(methodId);
      return { ok: true as const, data: { text: 'ok' } };
    };
    const stubConfig = { get: () => undefined } as unknown as ConfigManager;
    for (const badSbArgs of [
      ['inspect', '--yes', 'f.json'],
      ['inspect', '--include-security', 'f.json'],
      ['inspect', '--bogus', 'f.json'],
      ['inspect', 'a.json', 'b.json'],
      ['inspect', 'a.json', '--', 'b.json'],
      ['export', '--yes'],
      ['export', '--include-security'],
      ['export', '--bogus', 'out.json'],
      ['export', 'a.json', 'b.json'],
      ['export', 'a.json', '--', 'b.json'],
      ['import', '--bogus', 'f.json'],
      ['import', 'f.json', '--bogus'],
      ['import', 'a.json', 'b.json'],
      ['import', 'a.json', '--', 'b.json'],
    ]) {
      const code = await runSupportBundleCli({
        binary: 'goodvibes',
        command: 'support-bundle',
        caller: 'tui',
        args: badSbArgs,
        json: false,
        yes: false,
        invoke: sbInvoke,
        configManager: stubConfig,
        workingDirectory: '/tmp',
        stdout: () => {},
        stderr: () => {},
      });
      expect(code).toBe(2);
    }
    expect(sbCalls).toEqual([]);

    // Control: valid inspect, export (0 or 1 path), and import (--yes --include-security) still succeed.
    expect(await runSupportBundleCli({
      binary: 'goodvibes', command: 'support-bundle', caller: 'tui',
      args: ['export'], json: false, yes: false,
      invoke: sbInvoke, configManager: stubConfig, workingDirectory: '/tmp',
      stdout: () => {}, stderr: () => {},
    })).toBe(0);
    expect(await runSupportBundleCli({
      binary: 'goodvibes', command: 'support-bundle', caller: 'tui',
      args: ['inspect', 'f.json'], json: false, yes: false,
      invoke: sbInvoke, configManager: stubConfig, workingDirectory: '/tmp',
      stdout: () => {}, stderr: () => {},
    })).toBe(0);
    expect(sbCalls).toHaveLength(2);
  });
});
