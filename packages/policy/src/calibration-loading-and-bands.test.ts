import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgmentPort, JudgmentRequest, JudgmentResult, Questions, ResultFor } from '@goodvibes/judgment';
import {
  applyCalibratedRecordsToStakesPorts,
  applyCalibrationToStakesPorts,
  createJudgmentPolicyEvaluator,
  gateRegistry,
  loadAllActiveCalibrationRecords,
  PolicyGate,
  resolveGateCalibrationPath,
  saveLocalCalibrationRecord,
  type GateCalibrationRecord,
} from './index.ts';

const OUTWARD = 'engine.gate.side-effect.outward';
/** Sure of everything but whether the call goes out. */
const SURE_ANSWERS = {
  mutates: 0.02,
  secrets: 0.02,
  obfuscated: 0.02,
  catastrophic: 0.02,
  cardDetails: 0.02,
  irreversible: 0.02,
  beyondProject: 0.02,
  weakensSecurity: 0.02,
};
const NOTE = {
  workspaceRoot: '/tmp/ws',
  toolName: 'write_note',
  riskClass: 'write',
  summary: 'Update local workspace note',
  mode: 'jev-decides',
} as const;

function createStubGatePort(
  model: string,
  answerProbabilities: Readonly<Record<string, number>>,
): JudgmentPort {
  return {
    model,
    async ask<const Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
      const answers = Object.fromEntries(
        Object.entries(request.questions).map(([key, question]) => {
          if (question.type === 'noul') {
            const itemName = key.includes('__') ? key.split('__').slice(1).join('__') : key;
            const p = answerProbabilities[key] ?? answerProbabilities[itemName] ?? 0.02;
            return [key, { type: 'noul', noul: p } as ResultFor<typeof question>];
          }
          if (question.type === 'choice') {
            const firstOpt = Object.keys(question.criteria)[0] ?? 'other';
            const probs = Object.fromEntries(
              Object.keys(question.criteria).map((opt) => [opt, opt === firstOpt ? 0.95 : 0.01]),
            );
            return [key, { type: 'choice', choice: firstOpt, confidence: 0.95, probabilities: probs } as ResultFor<typeof question>];
          }
          const legend = Object.fromEntries(question.criteria.map((entry, idx) => [idx, entry]));
          const probabilities = Object.fromEntries(question.criteria.map((_, idx) => [idx, idx === 0 ? 0.95 : 0.05]));
          return [key, { type: 'score', score: 0, confidence: 0.95, legend, probabilities } as unknown as ResultFor<typeof question>];
        }),
      ) as JudgmentResult<Q>['answers'];
      return {
        answers,
        requestedModel: model,
        model,
        usage: { inputTokens: 16, outputTokens: 4 },
        latencyMs: 1,
        requestId: 'req_stub',
      };
    },
  };
}

function makeCalibratedRecord(overrides: Partial<GateCalibrationRecord> = {}): GateCalibrationRecord {
  return {
    at: '2026-12-15T00:00:00.000Z',
    endpoint: 'http://127.0.0.1:8080',
    model: 'local-sys1-7b',
    observedModels: ['local-sys1-7b'],
    decisions: gateRegistry.list().map((d) => ({
      name: d.name,
      version: d.version,
      accuracy: Math.max(0.95, d.accuracyFloor),
      automaticAccuracy: Math.max(0.96, d.accuracyFloor),
      accuracyFloor: d.accuracyFloor,
      checks: 40,
      passed: true,
    })),
    passed: true,
    bands: {
      byDecision: {
        [OUTWARD]: {
          yes: { actAt: 0.92, confirmAt: 0.75 },
          no: { actAt: 0.92, confirmAt: 0.75 },
        },
      },
    },
    ...overrides,
  };
}

describe('measurements of a decision model and the bands they set', () => {
  test('a measurement is read from gate-calibration.json, and one with bands that overlap is left out', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-policy-cal-'));
    try {
      expect(loadAllActiveCalibrationRecords(dir)).toEqual([]);

      const valid = makeCalibratedRecord();
      writeFileSync(resolveGateCalibrationPath(dir), JSON.stringify(valid), 'utf8');
      expect(loadAllActiveCalibrationRecords(dir)).toEqual([valid]);

      writeFileSync(
        resolveGateCalibrationPath(dir),
        JSON.stringify({
          ...valid,
          bands: {
            default: {
              yes: { actAt: 0.8, confirmAt: 0.4 },
              no: { actAt: 0.8, confirmAt: 0.4 },
            },
          },
        }),
        'utf8',
      );
      expect(loadAllActiveCalibrationRecords(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the bands of a measurement count for the model that was measured, and for no other', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-policy-cal-apply-'));
    try {
      const record = makeCalibratedRecord();
      saveLocalCalibrationRecord(dir, record);

      // The model is 80% sure that the call doesn't go out: enough for the usual band (75%), not for the measured one (92%)
      const rawPort = createStubGatePort('local-sys1-7b', { ...SURE_ANSWERS, outward: 0.2 });
      const usual = await new PolicyGate({ jev: createJudgmentPolicyEvaluator(rawPort) }).evaluate({ sessionId: 's_uncal', ...NOTE });
      expect(usual.action).toBe('allow');

      const measured = await new PolicyGate({
        jev: createJudgmentPolicyEvaluator(rawPort, { dataDir: dir, endpoint: 'http://127.0.0.1:8080' }),
      }).evaluate({ sessionId: 's_cal', ...NOTE });
      expect(measured.action).toBe('ask');
      expect(measured.reason).toContain('off this machine');

      const tiered = applyCalibrationToStakesPorts(
        { low: rawPort, high: createStubGatePort('different-model-32b', { outward: 0.2 }) },
        record,
        { endpoint: 'http://127.0.0.1:8080' },
      );
      expect(tiered.low?.calibratedBands?.byDecision?.[OUTWARD]?.no.actAt).toBe(0.92);
      expect(tiered.high.calibratedBands).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('of several measurements the one of the same address and model counts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-policy-cal-multi-'));
    try {
      const bandsAt = (actAt: number, confirmAt: number): GateCalibrationRecord['bands'] => ({
        byDecision: { [OUTWARD]: { yes: { actAt, confirmAt }, no: { actAt, confirmAt } } },
      });
      saveLocalCalibrationRecord(dir, makeCalibratedRecord({
        endpoint: 'http://127.0.0.1:11434',
        model: 'local-small-4b',
        observedModels: ['local-small-4b'],
        bands: bandsAt(0.96, 0.8),
      }));
      saveLocalCalibrationRecord(dir, makeCalibratedRecord({
        endpoint: 'https://api.typesafe.ai',
        model: 'jev-latest',
        observedModels: ['jev-latest'],
        bands: bandsAt(0.91, 0.75),
      }));
      const allRecords = loadAllActiveCalibrationRecords(dir);
      expect(allRecords).toHaveLength(2);

      // 85% sure: enough for the usual band, not for the measured one of this model
      const hostedPort = createStubGatePort('jev-latest', { ...SURE_ANSWERS, outward: 0.15 });
      const evalRes = await new PolicyGate({
        jev: createJudgmentPolicyEvaluator(hostedPort, { dataDir: dir, endpoint: 'https://api.typesafe.ai' }),
      }).evaluate({ sessionId: 's_hosted', ...NOTE });
      expect(evalRes.action).toBe('ask');

      // The same model at another address wasn't measured there
      const tiered = applyCalibratedRecordsToStakesPorts(
        { high: hostedPort, low: createStubGatePort('jev-latest', { outward: 0.15 }) },
        allRecords,
        { endpoint: 'https://api.typesafe.ai', lowEndpoint: 'http://127.0.0.1:9999' },
      );
      expect(tiered.high.calibratedBands?.byDecision?.[OUTWARD]?.no.actAt).toBe(0.91);
      expect(tiered.low?.calibratedBands).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
