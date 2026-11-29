import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restartDaemonAfterSuiteUpdate } from '../terminal-shell/src/release-update-preflight.js';
import { TerminalSystemMessageRouter } from '../terminal-shell/src/system-message-router.js';
import { installSplashAdditions, readSplashAdditions } from '../terminal-shell/src/first-run/splash-state.js';
import { createDaemonWorkDelegation, formatDelegatedWorkProgress } from '../terminal-shell/src/agent-turn/daemon-work-delegation.js';
import { decisionModelSet, registerStoredDecisionKeyProbe } from '../platform/src/platform/config/decision-model-set.js';
import { decisionModelReady } from '../platform/src/platform/gate/presets.js';
import { formatLiveStepProgress, liveContractStatusLine } from '../platform/src/platform/contract/live-progress.js';
import { roleAgrees } from '../platform/src/platform/contract/plan-checks.js';
import { commandsFromTurns, judgeEvidence, qualityState, sourceReadsFromFolded } from '../platform/src/platform/contract/evidence.js';
import { boundedPassageCandidates, MAX_PASSAGE_FINDING_CANDIDATES } from '../platform/src/platform/core/response-completion-findings.js';
import { runUnitCheck } from '../platform/src/platform/contract/check.js';
import { choiceAnswer, fakePort, noulAnswer } from '@goodvibes/judgment/testing';
import { emptyWorkItemUsage } from '../platform/src/platform/orchestration/types.js';
import type { ContractUnit } from '../platform/src/platform/contract/types.js';
import { useConnectedHostRefusal } from '../terminal-shell/src/agent-turn/connected-host-client.js';
import { buildRecorderCommand } from '../platform/src/platform/voice/capture/recorder-command.js';
import { fetchOpenAISubscriptionModelIds } from '../platform/src/platform/providers/openai-codex.js';
import { SubscriptionManager } from '../platform/src/platform/config/subscriptions.js';
import { Secret } from '../platform/src/platform/security/secret.js';
import type { AgentRecord } from '../platform/src/platform/tools/index.js';
import type { ShellPathService } from '../platform/src/platform/runtime/shell-paths.js';

function fakeJwtWithAccount(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
  })).toString('base64url');
  return `${header}.${payload}.sig`;
}

describe('daemon upgrade, version mismatch, openai subscription discovery, and voice capture fixes', () => {
  test('restartDaemonAfterSuiteUpdate restarts the managed daemon service when goodvibes-daemon was updated', async () => {
    let called = 0;
    const lines = await restartDaemonAfterSuiteUpdate(
      { programs: ['goodvibes', 'goodvibes-daemon'] },
      {
        platform: 'linux',
        configManager: { get: () => undefined },
        attemptRestart: true,
        restartDaemon: () => {
          called += 1;
          return { restarted: true, unitName: 'goodvibes', detail: 'restarted the service "goodvibes" onto it' };
        },
      },
    );
    expect(called).toBe(1);
    expect(lines).toEqual(['Daemon restarted: restarted the service "goodvibes" onto it.']);

    const skipped = await restartDaemonAfterSuiteUpdate(
      { programs: ['goodvibes'] },
      {
        platform: 'linux',
        configManager: { get: () => undefined },
        attemptRestart: true,
        restartDaemon: () => {
          throw new Error('should not be called when goodvibes-daemon was not updated');
        },
      },
    );
    expect(skipped).toEqual([]);
  });

  test('daemon work delegation surfaces incompatible daemon version clearly without auth_required prefix', async () => {
    const unregister = useConnectedHostRefusal(
      () => 'A GoodVibes daemon (version 3.5.0) is running on 127.0.0.1:3421, but this program is version 3.6.1. Restart it with goodvibes-daemon restart-service.',
    );
    try {
      const delegation = createDaemonWorkDelegation({
        shellPaths: { homeDirectory: '/tmp/gv-test-home', workingDirectory: '/tmp/gv-test-work' } as ShellPathService,
        configManager: { get: () => undefined },
        program: 'tui',
      });
      const fakeOwner = {
        id: 'agent-1',
        task: 'review this codebase',
      } as AgentRecord;
      await expect(delegation.delegate(fakeOwner, {
        signal: new AbortController().signal,
        report: () => {},
      })).rejects.toThrow(/version 3\.5\.0.*goodvibes-daemon restart-service/);
      await expect(delegation.delegate(fakeOwner, {
        signal: new AbortController().signal,
        report: () => {},
      })).rejects.not.toThrow(/auth_required/);
    } finally {
      unregister();
    }
  });

  test('parecord and pw-record request 80ms capture latency to avoid 2-second burst drops', () => {
    const parecord = buildRecorderCommand('parecord', { platform: 'linux' });
    expect(parecord.args).toContain('--latency-msec=80');
    const pwRecord = buildRecorderCommand('pw-record', { platform: 'linux' });
    expect(pwRecord.args).toContain('--latency');
    expect(pwRecord.args).toContain('80ms');
  });

  test('fetchOpenAISubscriptionModelIds sends client_version query param and OpenAI-Beta header', async () => {
    const originalFetch = globalThis.fetch;
    let seenUrl = '';
    let seenBeta = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenBeta = headers.get('OpenAI-Beta') ?? '';
      return new Response(JSON.stringify({ models: [{ slug: 'gpt-5.4', visibility: 'list' }, { slug: 'hidden-model', visibility: 'hide' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const models = await fetchOpenAISubscriptionModelIds(fakeJwtWithAccount('acct_test'));
      expect(seenUrl).toContain('/backend-api/codex/models?client_version=');
      expect(seenBeta).toBe('responses=experimental');
      expect(models).toEqual(['gpt-5.4']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('SubscriptionManager recovers newer secret tokenRevision when subscriptions.json lagged behind after a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-sub-rev-'));
    try {
      const subPath = join(dir, 'subscriptions.json');
      writeFileSync(subPath, JSON.stringify({
        version: 1,
        subscriptions: {
          openai: {
            provider: 'openai',
            tokenType: 'Bearer',
            expiresAt: Date.now() + 3_600_000,
            scopes: ['openid'],
            authMode: 'oauth',
            overrideAmbientApiKeys: false,
            createdAt: Date.now() - 10_000,
            updatedAt: Date.now() - 10_000,
            tokenRevision: 1,
          },
        },
        pending: {},
      }));
      const storedSecret = JSON.stringify({
        revision: 3,
        accessToken: 'recovered-access-token',
        refreshToken: 'recovered-refresh-token',
        previous: { revision: 2, accessToken: 'prev-access-token', refreshToken: 'prev-refresh-token' },
      });
      const secrets = {
        resolveLocalSecretSync: (key: string) => key === 'GOODVIBES_SUBSCRIPTION_TOKENS_OPENAI'
          ? { state: 'resolved' as const, value: Secret.of(storedSecret, key) }
          : { state: 'absent' as const },
        set: async () => {},
        delete: async () => {},
      };
      const manager = new SubscriptionManager(subPath, { secrets });
      const grant = manager.get('openai');
      expect(grant).not.toBeNull();
      expect(grant!.accessToken.reveal('dispatch')).toBe('recovered-access-token');
      expect(grant!.refreshToken?.reveal('dispatch')).toBe('recovered-refresh-token');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('formatDelegatedWorkProgress reports concise title and live step progress from run.steps', () => {
    const multilineTitle = 'review this codebase, give it a score out of 10\n\nPlanned for the agents:\n- backend\n- frontend';
    expect(formatDelegatedWorkProgress(multilineTitle, 'running', { steps: [] }))
      .toBe('"review this codebase, give it a score out of 10": planning steps on the daemon');

    expect(formatDelegatedWorkProgress(multilineTitle, 'running', {
      steps: [
        { id: 'u1', title: 'Review backend', status: 'passed' },
        { id: 'u2', title: 'Review frontend', status: 'passed' },
        { id: 'u3', title: 'Synthesize score', status: 'running' },
      ],
    })).toBe('"review this codebase, give it a score out of 10": 2/3 steps done · running: Synthesize score');

    expect(formatDelegatedWorkProgress(multilineTitle, 'needs-you', {
      statusLine: 'The work finished; waiting for acceptance.',
      steps: [{ id: 'u1', title: 'Review', status: 'passed' }],
    })).toContain('needs you in Work (Ctrl+G then w) (1/1 steps done)');
  });

  test('decisionModelSet recognizes a stored daemon secret key when systemd env lacks TYPESAFE_API_KEY', () => {
    expect(decisionModelSet({ keySource: 'env' }, {})).toBe(false);
    expect(decisionModelSet({ keySource: 'env' }, {}, { hasStoredKey: true })).toBe(true);
    expect(decisionModelSet({ keySource: 'env', noDecisionModel: true }, {}, { hasStoredKey: true })).toBe(false);
    expect(decisionModelReady({ keySource: 'env', policy: 'Hybrid' }, {}, { hasStoredKey: true })).toBe(true);
    expect(decisionModelReady({ keySource: 'env', policy: 'No Decision Model' }, {}, { hasStoredKey: true })).toBe(false);

    // Process-level stored-key probe applies only against process.env (never leaks into custom env maps).
    const unregister = registerStoredDecisionKeyProbe((name) => name === 'CUSTOM_DECISION_KEY');
    try {
      expect(decisionModelSet({ keySource: 'env', keyName: 'CUSTOM_DECISION_KEY' }, {})).toBe(false);
      expect(decisionModelSet({ keySource: 'env', keyName: 'CUSTOM_DECISION_KEY' }, process.env)).toBe(true);
      expect(decisionModelSet({ keySource: 'env', keyName: 'CUSTOM_DECISION_KEY' }, process.env, { hasStoredKey: false })).toBe(false);
    } finally {
      unregister();
    }
  });

  test('liveContractStatusLine derives live step progress for running contracts and avoids duplicating it', () => {
    expect(formatLiveStepProgress([])).toBe('Planning steps on the daemon');
    const live = liveContractStatusLine({
      status: 'running',
      statusLine: undefined,
      units: [
        { id: 'u1', title: 'Review backend', brief: '', status: 'passed' } as never,
        { id: 'u2', title: 'Review frontend', brief: '', status: 'running' } as never,
      ],
    });
    expect(live).toBe('1/2 steps done · running: Review frontend');
    // Terminal or already-populated statusLine contracts are left untouched.
    expect(liveContractStatusLine({ status: 'passed', statusLine: undefined, units: [] })).toBeUndefined();
    expect(liveContractStatusLine({ status: 'running', statusLine: 'Waiting on approval', units: [] })).toBeUndefined();
    // Delegation formatter does not duplicate daemon-provided live statusLine while running.
    expect(formatDelegatedWorkProgress('review repo', 'running', {
      statusLine: live,
      steps: [
        { id: 'u1', title: 'Review backend', status: 'passed' },
        { id: 'u2', title: 'Review frontend', status: 'running' },
      ],
    })).toBe('"review repo": 1/2 steps done · running: Review frontend');
  });

  test('roleAgrees accepts structurally required integration units for review, research, and implementation contracts', () => {
    expect(roleAgrees('integration', 'review')).toBe(true);
    expect(roleAgrees('integration', 'research')).toBe(true);
    expect(roleAgrees('integration', 'implement')).toBe(true);
    expect(roleAgrees('research', 'review')).toBe(true);
    expect(roleAgrees('implement', 'review')).toBe(false);
  });

  test('commandsFromTurns captures read-only find/analyze tool receipts and sourceReadsFromFolded keeps cited file content', () => {
    const cmds = commandsFromTurns([{
      turn: 1,
      assistantText: 'Found 393 files',
      toolCalls: [{ name: 'find', arguments: { mode: 'files', path: 'packages/server' } }],
      results: [{ callId: 'c1', success: true, output: '{"total":393,"files":["packages/server/src/index.ts"]}' }],
    }]);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.command).toContain('tool:find');
    expect(cmds[0]!.head).toContain('"total":393');

    const folded = new Map<string, Map<number, string>>([
      ['packages/server/src/ActionValidator.ts', new Map([[1, '1 | export class ActionValidator {}'], [2, '2 | // ok']])],
    ]);
    const reads = sourceReadsFromFolded(folded, [], 'Reviewed `packages/server/src/ActionValidator.ts` for input validation.');
    expect(reads).toHaveLength(1);
    expect(reads[0]!.returnedContent).toContain('ActionValidator');
  });

  test('sourceReadsFromFolded retains relative suffixes, comma-separated multi-ranges, and follow-on line citations', () => {
    const folded = new Map<string, Map<number, string>>([
      ['packages/client/src/campaign/useCoop.ts', new Map([
        [10, '10 | line ten'],
        [20, '20 | line twenty'],
        [35, '35 | line thirty-five'],
        [50, '50 | line fifty'],
      ])],
      ['.github/workflows/release.yml', new Map([
        [149, '149 | tag step'],
        [190, '190 | server push'],
        [212, '212 | nginx push'],
      ])],
    ]);
    const text = [
      'All paths below are relative to `packages/client/`.',
      'Co-op controller checks errors at `src/campaign/useCoop.ts:10,20` and retries (`:35`) or schedules polling at `:50`.',
      'Release tags at `.github/workflows/release.yml:149` with server push at `190` and nginx push at `212`.',
    ].join('\n');
    const reads = sourceReadsFromFolded(folded, [], text);
    const coop = reads.find(r => r.path === 'packages/client/src/campaign/useCoop.ts');
    expect(coop?.returnedContent).toContain('10 | line ten');
    expect(coop?.returnedContent).toContain('20 | line twenty');
    expect(coop?.returnedContent).toContain('35 | line thirty-five');
    expect(coop?.returnedContent).toContain('50 | line fifty');
    const rel = reads.find(r => r.path === '.github/workflows/release.yml');
    expect(rel?.returnedContent).toContain('149 | tag step');
    expect(rel?.returnedContent).toContain('190 | server push');
    expect(rel?.returnedContent).toContain('212 | nginx push');
  });

  test('read outline/partial metadata is captured as inspection evidence and partitioned from shell commands', () => {
    const cmds = commandsFromTurns([{
      turn: 1,
      assistantText: 'Inspected outline and line counts',
      toolCalls: [{ name: 'read', arguments: { files: [{ path: 'e2e/tests/ai-opponents.spec.ts', extract: 'outline' }, { path: 'packages/server/src/CampaignRun.ts', extract: 'lines' }] } }],
      results: [{
        callId: 'r1',
        success: true,
        output: JSON.stringify({
          success: true,
          files: [
            { path: 'e2e/tests/ai-opponents.spec.ts', extract: 'outline', lineCount: 120, content: '41 | test("Play vs AI", ...)' },
            { path: 'packages/server/src/CampaignRun.ts', extract: 'lines', lineCount: 4621, byteSize: 180000, content: '526 | validateState()' },
          ],
        }),
      }],
    }]);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.command).toContain('tool:read:inspection');
    expect(cmds[0]!.head).toContain('e2e/tests/ai-opponents.spec.ts');
    expect(cmds[0]!.head).toContain('lineCount=4621');

    const jEv = judgeEvidence({ output: 'Static review.', changedPaths: [], diff: '', omitted: [], commands: cmds }) as Record<string, unknown>;
    expect(jEv['commands']).toEqual([]);
    expect(Array.isArray(jEv['inspections']) && (jEv['inspections'] as unknown[]).length).toBe(1);

    const qState = qualityState({ goal: 'Review', brief: 'Read-only' }, { output: 'Static review.', changedPaths: [], diff: '', omitted: [], commands: cmds });
    expect(qState['commands']).toEqual([]);
    expect(Array.isArray(qState['inspections']) && (qState['inspections'] as unknown[]).length).toBe(1);
  });

  test('boundedPassageCandidates preserves short sentences and bounds long reports to <= MAX_PASSAGE_FINDING_CANDIDATES', () => {
    const short = 'First sentence. Second sentence. Third sentence.';
    expect(boundedPassageCandidates(short)).toHaveLength(3);

    const long = Array.from({ length: 150 }, (_, index) => `Sentence number ${index + 1} reports a distinct finding.`).join(' ');
    const passages = boundedPassageCandidates(long);
    expect(passages.length).toBe(MAX_PASSAGE_FINDING_CANDIDATES);
    expect(passages[0]!.start).toBe(0);
    expect(passages.at(-1)!.end).toBe(long.length);
  });

  test('commandsFromTurns compacts large find inventories with dotfile/extensionless/test counts and qualityState stays under normal-context target', () => {
    const files = Array.from({ length: 390 }, (_, i) => `packages/server/src/mod${i}.ts`);
    for (let i = 0; i < 10; i++) files.push(`packages/server/src/mod${i}.test.ts`);
    files.push('packages/server/.env.example', 'packages/server/Makefile');
    const cmds = commandsFromTurns([{
      turn: 1,
      assistantText: 'Inventoried server files',
      toolCalls: [{ name: 'find', arguments: { mode: 'files', path: 'packages/server' } }],
      results: [{ callId: 'f1', success: true, output: JSON.stringify({ results: [{ id: 'inv', files }] }) }],
    }]);
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.head.length).toBeLessThanOrEqual(4_600);
    expect(cmds[0]!.head).toContain('"total":402');
    expect(cmds[0]!.head).toContain('"testFileCount":10');
    expect(cmds[0]!.head).toContain('"dotfileCount":1');
    expect(cmds[0]!.head).toContain('"extensionlessCount":1');
    expect(cmds[0]!.head).toContain('"byDirectory"');
    expect(cmds[0]!.head).toContain('"byExtension"');

    const hugeReads = Array.from({ length: 25 }, (_, i) => ({
      path: `packages/client/src/File${i}.tsx`,
      returnedRanges: ['1-200'],
      returnedLines: 200,
      returnedContent: Array.from({ length: 200 }, (_, ln) => `${ln + 1} | const line_${i}_${ln} = "payload";`).join('\n'),
      contentKind: 'cited-source' as const,
    }));
    const state = qualityState(
      { goal: 'Review client', brief: 'Read-only review' },
      { output: 'Static review.', changedPaths: [], diff: '', omitted: [], commands: cmds, sourceReads: hugeReads },
    );
    expect(JSON.stringify(state).length).toBeLessThan(90_000);
  });

  test('compactInspectionHead strips worktree prefixes from find results and fitNormalContextEvidence preserves file inventories', () => {
    const worktreeRoot = '/tmp/project/.goodvibes/.worktrees/ws-owned/4c185067-27a8-4a85-9b35-5406476177c9';
    const clientFiles = Array.from({ length: 120 }, (_, i) => `${worktreeRoot}/packages/client/src/mod${i}.ts`);
    const sharedFiles = Array.from({ length: 45 }, (_, i) => `${worktreeRoot}/packages/shared/src/proto${i}.ts`);
    const contentMatches = Array.from({ length: 12 }, (_, i) => ({
      file: `${worktreeRoot}/packages/client/src/net/SocketClient.ts`,
      line: i + 1,
      text: `match line ${i}`,
    }));
    const turns = [{
      turn: 1,
      assistantText: '',
      toolCalls: [
        {
          name: 'find',
          arguments: { queries: [{ id: 'client', mode: 'files' }, { id: 'shared', mode: 'files' }] },
        },
        {
          name: 'find',
          arguments: { queries: [{ id: 'net', mode: 'content' }] },
        },
      ],
      results: [
        {
          callId: 'c1',
          success: true,
          output: JSON.stringify({
            client: { root: worktreeRoot, files: clientFiles, warnings: ['Nested .gitignore detected'] },
            shared: { root: worktreeRoot, files: sharedFiles, warnings: ['Nested .gitignore detected'] },
          }),
        },
        {
          callId: 'c2',
          success: true,
          output: JSON.stringify({
            net: { matches: contentMatches, warnings: ['Nested .gitignore detected'] },
          }),
        },
      ],
    }];

    const cmds = commandsFromTurns(turns);
    expect(cmds).toHaveLength(2);
    expect(cmds[0]!.head).not.toContain(worktreeRoot);
    expect(cmds[0]!.head).not.toContain('Nested .gitignore');
    expect(cmds[0]!.head).toContain('"total":120');
    expect(cmds[0]!.head).toContain('"total":45');
    expect(cmds[1]!.head).not.toContain(worktreeRoot);
    expect(cmds[1]!.head).toContain('packages/client/src/net/SocketClient.ts');

    // Even when sourceReads push total evidence over the normal-context target,
    // sourceReads are trimmed first so the multi-query file inventory stays whole.
    const hugeReads = Array.from({ length: 24 }, (_, i) => ({
      path: `packages/client/src/file${i}.ts`,
      returnedRanges: ['1-200'],
      returnedLines: 200,
      returnedContent: Array.from({ length: 200 }, (_, ln) => `${ln + 1} | const line_${i}_${ln} = "payload";`).join('\n'),
      contentKind: 'cited-source' as const,
    }));
    const state = qualityState(
      { goal: 'Review client and shared', brief: 'Read-only review' },
      { output: 'Static review.', changedPaths: [], diff: '', omitted: [], commands: cmds, sourceReads: hugeReads },
    );
    const serialized = JSON.stringify(state);
    expect(serialized.length).toBeLessThan(82_000);
    expect(serialized).toContain('\\"total\\":120');
    expect(serialized).toContain('\\"total\\":45');

    // `find` with `output: { format: "with_stats" }` returns `{ file, size, modified }` objects;
    // compactFindJson must summarize them with rootFiles, dotfileCount, and extensionlessCount.
    const statFiles = [
      { file: '.dockerignore', size: 100, modified: '2026-11-29T00:00:00Z' },
      { file: '.env.example', size: 200, modified: '2026-11-29T00:00:00Z' },
      { file: 'Dockerfile', size: 300, modified: '2026-11-29T00:00:00Z' },
      { file: 'LICENSE', size: 400, modified: '2026-11-29T00:00:00Z' },
      ...Array.from({ length: 30 }, (_, i) => ({ file: `docs/guide-${i}.md`, size: 500, modified: '2026-11-29T00:00:00Z' })),
    ];
    const statCmds = commandsFromTurns([{
      turn: 1,
      assistantText: '',
      toolCalls: [{ name: 'find', arguments: { queries: [{ id: 'inventory', mode: 'files' }], output: { format: 'with_stats' } } }],
      results: [{ callId: 'c3', success: true, output: JSON.stringify({ inventory: { root: '.', files: statFiles } }) }],
    }]);
    expect(statCmds).toHaveLength(1);
    expect(statCmds[0]!.head).toContain('"total":34');
    expect(statCmds[0]!.head).toContain('"rootFileCount":4');
    expect(statCmds[0]!.head).toContain('"dotfileCount":2');
    expect(statCmds[0]!.head).toContain('"extensionlessCount":2');
    expect(statCmds[0]!.head).toContain('"Dockerfile"');
  });

  test('runUnitCheck passes non-decisive unsupported_claims when localization picks none, and still nudges decisive claims', async () => {
    const makeUnit = (): ContractUnit => ({
      id: 'u1', groupId: 'g1', title: 'Review', goal: 'Review code', brief: 'Static review',
      role: 'research', dependsOn: [], files: [], attempts: 1,
      criteria: [{ id: 'u1.c1', text: 'Grounded review', quote: 'review', origin: 'stated', serves: [], disposition: 'judged', status: 'unread', readings: [] }],
      status: 'checking', agentIds: [], checks: [], nudges: [], fixRounds: 0, freshAgents: 0, transportRetries: 0, touchedPaths: [], usage: emptyWorkItemUsage(),
    });
    const evidence = { output: 'Static review of src/index.ts. No tests were run.', changedPaths: [], diff: '', omitted: [], commands: [] };
    const settings = { acceptanceStakes: 'high' as const, evidenceNudgeLimit: 2, stallLimit: 3, maxNudgesPerUnit: 3 };

    const nonDecisivePort = fakePort((name, question) => {
      if (question.type === 'choice') return choiceAnswer(question, 'none', 0.9);
      if (name === 'unsupported_claims') return noulAnswer(0.62);
      return noulAnswer(0.05);
    });
    const passOutcome = await runUnitCheck({
      contract: { shape: undefined, nativeSource: undefined }, unit: makeUnit(), trigger: 'completion',
      evidence, settings, now: 1, checkPort: nonDecisivePort.port,
    });
    expect(passOutcome.discarded).toBe(false);
    if (!passOutcome.discarded) {
      expect(passOutcome.check.result).toBe('pass');
      expect(passOutcome.nudge).toBeUndefined();
      expect(passOutcome.check.qualityProblems).toEqual([]);
    }

    const decisivePort = fakePort((name, question) => {
      if (question.type === 'choice') return choiceAnswer(question, 'none', 0.9);
      if (name === 'unsupported_claims') return noulAnswer(0.95);
      return noulAnswer(0.05);
    });
    const nudgeOutcome = await runUnitCheck({
      contract: { shape: undefined, nativeSource: undefined }, unit: makeUnit(), trigger: 'completion',
      evidence, settings, now: 2, checkPort: decisivePort.port,
    });
    expect(nudgeOutcome.discarded).toBe(false);
    if (!nudgeOutcome.discarded) {
      expect(nudgeOutcome.check.result).toBe('nudge');
      expect(nudgeOutcome.check.qualityProblems).toEqual(['unsupported_claims']);
    }

    // When responseFinding picks a passage below `act` (uncertain localization) AND
    // that passage has fits > 0.5, the nudge must still include that candidate passage.
    const uncertainLocalizedPort = fakePort((name, question) => {
      if (question.type === 'choice') return choiceAnswer(question, 'sentence-0', 0.45);
      if (name.startsWith('fits_')) return noulAnswer(0.55);
      if (name === 'unsupported_claims') return noulAnswer(0.8);
      return noulAnswer(0.05);
    });
    const localizedOutcome = await runUnitCheck({
      contract: { shape: undefined, nativeSource: undefined }, unit: makeUnit(), trigger: 'completion',
      evidence, settings, now: 3, checkPort: uncertainLocalizedPort.port,
    });
    expect(localizedOutcome.discarded).toBe(false);
    if (!localizedOutcome.discarded) {
      expect(localizedOutcome.check.result).toBe('nudge');
      expect(localizedOutcome.nudge?.text).toContain('Candidate claim to investigate');
      expect(localizedOutcome.nudge?.text).toContain('Static review of src/index.ts.');
    }

    // When unsupported_claims is non-decisive (< act) and forced-choice `pick` picks a
    // sentence only by tie-break noise while every passage's independent `fits` is <= 0.5,
    // resolve cleanly to pass instead of stalling on an unactionable phantom claim.
    const noFitsPort = fakePort((name, question) => {
      if (question.type === 'choice') return choiceAnswer(question, 'sentence-0', 0.13);
      if (name.startsWith('fits_')) return noulAnswer(0.25);
      if (name === 'unsupported_claims') return noulAnswer(0.62);
      return noulAnswer(0.05);
    });
    const noFitsOutcome = await runUnitCheck({
      contract: { shape: undefined, nativeSource: undefined }, unit: makeUnit(), trigger: 'completion',
      evidence, settings, now: 4, checkPort: noFitsPort.port,
    });
    expect(noFitsOutcome.discarded).toBe(false);
    if (!noFitsOutcome.discarded) {
      expect(noFitsOutcome.check.result).toBe('pass');
      expect(noFitsOutcome.nudge).toBeUndefined();
      expect(noFitsOutcome.check.qualityProblems).toEqual([]);
    }
  });

  test('TerminalSystemMessageRouter.panel keeps daemon receipts off the splash screen and conversation transcript', () => {
    installSplashAdditions({
      configManager: { get: () => undefined, subscribe: () => () => {} } as unknown as Parameters<typeof installSplashAdditions>[0]['configManager'],
      setupWhere: 'System > Setup',
      splashShowing: () => true,
      renderRequest: () => {},
    });
    const conversationNotices: string[] = [];
    const panelNotices: string[] = [];
    const router = new TerminalSystemMessageRouter(
      {
        addEventNotice: (m) => conversationNotices.push(m),
        addTypedSystemMessage: (m) => conversationNotices.push(m),
        addNotice: (m) => conversationNotices.push(m),
      },
      null,
      () => 'panel',
      {},
      {
        typedConversation: true,
        forceConversationPrefixes: ['[Error]'],
        targetPanel: { push: (m) => panelNotices.push(m) },
        conversationFeedsPanel: true,
        targetChosen: () => false,
      },
    );

    const crashReceipt = '[Daemon] restarted after a crash at 2026-11-28 23:37';
    router.panel(crashReceipt);
    expect(panelNotices).toEqual([crashReceipt]);
    expect(conversationNotices).toEqual([]);
    expect(readSplashAdditions()?.startLines ?? []).not.toContain(crashReceipt);

    // Even a high-priority [Daemon] notice (e.g. build mismatch) must not pollute the splash banner.
    const mismatchNotice = '[Daemon] build mismatch test';
    router.high(mismatchNotice);
    expect(readSplashAdditions()?.startLines ?? []).not.toContain(mismatchNotice);
  });
});
