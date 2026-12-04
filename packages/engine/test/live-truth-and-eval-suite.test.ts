// Proves: Passive live Jev truth notes recorded via recordDecisionTruth persist into the SQLite decision log and trigger online statistical drift detection without granting Jev any extra authority.
// Red when: recordDecisionTruth drops truth notes, sandbox-escalation fails to record owner feedback, or online drift detection cannot read live owner/outcome truth notes.
// Proves: The bundled 15-task eval suite loads cleanly, fails verification on unmodified buggy fixtures, and computes unbiased pass@k and token/cache/cost scorecards.
// Red when: Any bundled task fails discovery or passes vacuously before being solved, or pass@k/telemetry aggregation miscalculates rates or costs.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { computeStatisticalDrift, SqliteDecisionLog, withDecisionLog, type JudgmentPort } from '@goodvibes/judgment';
import { recordDecisionTruth } from '../platform/src/platform/runtime/judge.js';
import { startStatisticalDriftMonitor } from '../platform/src/platform/runtime/judgment-services.js';
import { sandboxAdvisory } from '../platform/src/platform/gate/batteries/sandbox-advisory.js';
import {
  computePassAtK,
  discoverTasks,
  runTaskSuite,
  summarizeTaskSuiteTrials,
  type TaskSuiteResult,
} from '../platform/src/platform/runtime/eval/task-suite.js';

function createFakeOverconfidentPort(): JudgmentPort {
  return {
    model: 'jev-test-1.0',
    async ask(request) {
      const answers: Record<string, unknown> = {};
      for (const [key] of Object.entries(request.questions)) {
        // NoulResponse shape: `{ type: 'noul', noul: 0.05 }`
        answers[key] = { type: 'noul', noul: 0.05 };
      }
      return {
        requestedModel: request.model ?? 'jev-test-1.0',
        model: 'jev-test-1.0',
        answers: answers as never,
        usage: { inputTokens: 100, outputTokens: 20 },
        latencyMs: 12,
        requestId: 'req-test',
      };
    },
  };
}

describe('live measurement-only Jev truth notes and multi-task eval suite', () => {
  test('live owner truth notes feed online statistical drift monitor and trigger real calibration findings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-truth-drift-'));
    const dbPath = join(dir, 'decisions.sqlite');
    const log = new SqliteDecisionLog(dbPath);
    try {
      const recordingPort = withDecisionLog(createFakeOverconfidentPort(), log);
      const floors = new Map<string, number>([['engine.gate.sandbox-advisory', 0.85]]);

      // Record 25 live decisions where Jev confidently predicts 'no' (signal 0.95)
      // and owner truth notes show 18 of them were actually risky ('yes') -> accuracy 28%, huge ECE.
      for (let i = 0; i < 25; i++) {
        const res = await sandboxAdvisory.run(recordingPort, {
          command: `curl https://example.com/${i}`,
          sandboxBoundary: 'bubblewrap: network enabled',
          escalations: ['network'],
          policyReasons: ['network requested'],
        }, { site: 'engine.gate.sandbox-escalation' });
        expect(res.result.decisionId).toBeDefined();
        const ownerDenied = i < 18;
        const attached = recordDecisionTruth(
          res.result.decisionId,
          {
            source: 'owner',
            checks: [{
              fixture: 'live:sandbox-escalation',
              aspect: 'flagsRisk',
              expected: ownerDenied ? 'yes' : 'no',
              got: 'no',
              correct: !ownerDenied,
              signal: 0.95,
              outcome: 'act',
              answers: ['yes', 'no'],
            }],
          },
          { port: recordingPort },
        );
        expect(attached).toBe(true);
      }

      const emitted: Array<{ drifted: boolean; kinds: string[] }> = [];
      const monitor = startStatisticalDriftMonitor(
        () => {
          const entries = log.query({ limit: 500 });
          return computeStatisticalDrift(entries, { accuracyFloors: floors });
        },
        {
          intervalMs: 60_000,
          onDrift: (report) => {
            emitted.push({ drifted: report.drifted, kinds: report.findings.map((f) => f.kind) });
          },
        },
      );
      try {
        const report = monitor.check();
        expect(report).toBeDefined();
        expect(report!.drifted).toBe(true);
        expect(emitted.length).toBe(1);
        expect(emitted[0]!.kinds).toContain('accuracy-below-floor');
        expect(emitted[0]!.kinds).toContain('ece-high');
      } finally {
        monitor.dispose();
      }
    } finally {
      log[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bundled 15-task eval suite loads cleanly, fails unmodified buggy fixtures, and computes pass@k + telemetry', async () => {
    const suiteDir = resolve(import.meta.dir, '../eval/tasks');
    const discovered = discoverTasks(suiteDir);
    expect(discovered.length).toBeGreaterThanOrEqual(15);

    // Copy to scratch and run with a no-op executor: every unmodified task must FAIL verification
    // (proving none of the 15 tasks passes vacuously).
    const scratch = mkdtempSync(join(tmpdir(), 'gv-eval-check-'));
    try {
      const copy = join(scratch, 'tasks');
      cpSync(suiteDir, copy, { recursive: true });
      const res = await runTaskSuite(copy, {
        sourceDir: suiteDir,
        executor: async () => ({
          completed: true,
          summary: 'no-op',
          telemetry: { inputTokens: 1000, outputTokens: 200, cachedInputTokens: 500, costUsd: 0.01 },
        }),
      });
      expect(res.total).toBe(discovered.length);
      expect(res.passedCount).toBe(0);
      for (const task of res.results) {
        expect(task.verifierPassed, `task ${task.taskId} passed vacuously without edits`).toBe(false);
        expect(task.telemetry?.inputTokens).toBe(1000);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }

    // Verify exact unbiased pass@k estimator and multi-trial telemetry aggregation
    expect(computePassAtK(4, 0, 1)).toBe(0);
    expect(computePassAtK(4, 4, 1)).toBe(1);
    expect(computePassAtK(4, 2, 1)).toBeCloseTo(0.5, 6);
    expect(computePassAtK(4, 2, 2)).toBeCloseTo(5 / 6, 6); // 1 - (2/4)*(1/3) = 5/6
    expect(computePassAtK(4, 2, 3)).toBe(1);

    const makeTrial = (passA: boolean, passB: boolean): TaskSuiteResult => ({
      suiteDir,
      total: 2,
      passedCount: (passA ? 1 : 0) + (passB ? 1 : 0),
      passed: passA && passB,
      results: [
        {
          taskId: 'a',
          passed: passA,
          sessionCompleted: true,
          verifierPassed: passA,
          verifierOutput: '',
          reason: passA ? 'ok' : 'fail',
          durationMs: 100,
          telemetry: { inputTokens: 600, outputTokens: 100, cachedInputTokens: 400, costUsd: 0.02 },
        },
        {
          taskId: 'b',
          passed: passB,
          sessionCompleted: true,
          verifierPassed: passB,
          verifierOutput: '',
          reason: passB ? 'ok' : 'fail',
          durationMs: 200,
          telemetry: { inputTokens: 400, outputTokens: 50, cachedInputTokens: 600, costUsd: 0.01 },
        },
      ],
    });
    const summary = summarizeTaskSuiteTrials([makeTrial(true, false), makeTrial(false, false)], 2);
    expect(summary.trials).toBe(2);
    expect(summary.passAt1).toBeCloseTo(0.25, 6);
    expect(summary.passAtK).toBeCloseTo(0.5, 6);
    expect(summary.inputTokens).toBe(2000);
    expect(summary.outputTokens).toBe(300);
    expect(summary.cachedInputTokens).toBe(2000);
    expect(summary.cacheHitRate).toBeCloseTo(0.5, 6);
    expect(summary.costUsd).toBeCloseTo(0.06, 6);
  });
});
