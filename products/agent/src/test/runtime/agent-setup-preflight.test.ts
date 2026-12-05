// Proves: The unified Agent setup preflight consolidates daemon host (including stopped-but-installed), provider/model auth & fallbacks, isolated Agent Knowledge (/api/goodvibes-agent/knowledge/*), channels/surfaces (credentials & webhook/polling posture), and voice/audio readiness without nagging on disabled optional features, and surfaces the overview in both System -> Setup and `setup status`.
// Red when: Any preflight check misclassifies host/auth/knowledge/channel/voice state, nags on disabled optional features, fails to reuse/refresh cached discovery across entrypoints, or drops the preflight overview from setupPlaceHooks or setup status.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import type { DaemonServiceControl } from '@goodvibes/engine/platform/platform/runtime/client';
import type { VoiceRuntimeStatus } from '@goodvibes/engine/platform/platform/voice';
import { connectedHostOperatorTokenPath } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-auth';
import { applyRuntimeConfigValue } from '@goodvibes/engine/terminal-shell/cli-config-overrides';
import {
  formatAgentSetupPreflight,
  invalidateAgentSetupPreflightCache,
  peekAgentSetupPreflight,
  runAgentSetupPreflight,
  type PreflightFetchLike,
} from '@goodvibes/engine/terminal-shell/agent-setup-preflight';
import { setupPlaceHooks, type SetupPlaceItem } from '@goodvibes/engine/terminal-shell/setup-command';
import { inspectCliExternalRuntime } from '../../cli/external-runtime.ts';
import { renderOnboardingCliStatus } from '../../cli/status.ts';
import { makeProjectTempDir } from '../helpers/project-temp.ts';

afterEach(() => {
  invalidateAgentSetupPreflightCache();
});

function createTestEnv(label: string) {
  const root = makeProjectTempDir(label);
  const workingDirectory = join(root, 'workspace');
  const homeDirectory = join(root, 'home');
  const configDir = join(homeDirectory, '.goodvibes', 'goodvibes-agent');
  mkdirSync(workingDirectory, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const configManager = new ConfigManager({
    surfaceRoot: 'goodvibes-agent',
    workingDir: workingDirectory,
    homeDir: homeDirectory,
    configDir,
  });
  return { root, workingDirectory, homeDirectory, configManager };
}

function writeOperatorToken(homeDirectory: string, token: string): string {
  const path = connectedHostOperatorTokenPath(homeDirectory);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ token }), 'utf8');
  return path;
}

function fakeVoiceStatus(overrides: Partial<VoiceRuntimeStatus> = {}): VoiceRuntimeStatus {
  return {
    platform: 'linux-x64',
    state: 'not-provisioned',
    tts: {
      engine: 'piper',
      binaryPresent: false,
      voicePresent: false,
      binaryPath: '/tmp/piper',
      modelPath: '/tmp/voice.onnx',
    },
    stt: {
      engine: 'whisper-cpp',
      supported: true,
      state: 'not-provisioned',
      binaryPresent: false,
      modelPresent: false,
      binaryPath: '/tmp/whisper-cli',
      modelPath: '/tmp/ggml-tiny.en.bin',
    },
    offerBytes: 64_000_000,
    ...overrides,
  };
}

function fakeServiceControl(entries: ReturnType<DaemonServiceControl['snapshot']>): DaemonServiceControl {
  return {
    snapshot: () => entries,
    start: () => ({ ok: false, error: 'not called in read-only preflight' }),
    restart: () => ({ ok: false, error: 'not called in read-only preflight' }),
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('unified preflight reports ready across host, model/fallbacks, isolated knowledge, channels, and voice without nagging on disabled optional features', async () => {
  const { workingDirectory, homeDirectory, configManager } = createTestEnv('preflight-ready');
  writeOperatorToken(homeDirectory, 'test-operator-credential-local');
  applyRuntimeConfigValue(configManager, 'provider.model', 'openai:gpt-5.2');
  applyRuntimeConfigValue(configManager, 'provider.fallbackModels', ['anthropic:claude-sonnet-4-5']);

  const fetchImpl: PreflightFetchLike = async (url) => {
    if (url.endsWith('/api/goodvibes-agent/knowledge/status')) return jsonResponse(200, { ready: true, isolated: true });
    if (url.endsWith('/status')) return jsonResponse(200, { ok: true });
    return jsonResponse(404, { error: 'not found' });
  };

  const report = await runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    env: {
      OPENAI_API_KEY: 'fixture-openai-env',
      ANTHROPIC_API_KEY: 'fixture-anthropic-env',
    },
    fetchImpl,
    readLocalVoiceStatus: () => fakeVoiceStatus(),
    now: () => 1_700_000_000_000,
  });

  expect(report.daemonHost.status, report.daemonHost.summary).toBe('ready');
  expect(report.daemonHost.state).toBe('running');
  expect(report.providerModel.status, report.providerModel.summary).toBe('ready');
  expect(report.providerModel.activeModelReady).toBe(true);
  expect(report.providerModel.configuredProviders).toContain('openai');
  expect(report.providerModel.configuredProviders).toContain('anthropic');
  expect(report.providerModel.fallbackConfigured).toBe(true);
  expect(report.providerModel.fallbackReady).toBe(true);
  expect(report.agentKnowledge.status, report.agentKnowledge.summary).toBe('ready');
  expect(report.agentKnowledge.isolated).toBe(true);
  expect(report.channels.status, report.channels.summary).toBe('disabled');
  expect(report.voice.status, report.voice.summary).toBe('ready'); // OpenAI cloud voice key present
  expect(report.overall).toBe('ready');
  expect(report.nextSteps).toEqual([]);

  // Disabled voice (no cloud voice keys, local not installed, voice off) must not nag either
  invalidateAgentSetupPreflightCache();
  const quietVoice = await runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    env: { ANTHROPIC_API_KEY: 'fixture-anthropic-env' },
    activeModelReady: true,
    fetchImpl,
    readLocalVoiceStatus: () => fakeVoiceStatus(),
    now: () => 1_700_000_001_000,
  });
  expect(quietVoice.voice.status).toBe('disabled');
  expect(quietVoice.channels.status).toBe('disabled');
  expect(quietVoice.nextSteps).toEqual([]);
});

test('unified preflight classifies stopped-but-installed daemon, degraded channels/webhooks, partial voice, and unready fallbacks with exact next steps', async () => {
  const { workingDirectory, homeDirectory, configManager } = createTestEnv('preflight-degraded');
  applyRuntimeConfigValue(configManager, 'provider.model', 'openai:gpt-5.2');
  applyRuntimeConfigValue(configManager, 'provider.fallbackModels', ['groq:llama-3.3-70b']);
  applyRuntimeConfigValue(configManager, 'surfaces.telegram.enabled', true);
  applyRuntimeConfigValue(configManager, 'surfaces.telegram.botToken', 'fixture-tg-token');
  applyRuntimeConfigValue(configManager, 'surfaces.telegram.mode', 'webhook');
  applyRuntimeConfigValue(configManager, 'surfaces.slack.enabled', true);
  applyRuntimeConfigValue(configManager, 'surfaces.slack.botToken', 'fixture-slack-token');
  applyRuntimeConfigValue(configManager, 'surfaces.slack.signingSecret', 'fixture-slack-secret');
  applyRuntimeConfigValue(configManager, 'danger.httpListener', false);

  const fetchImpl: PreflightFetchLike = async () => {
    throw new Error('ECONNREFUSED');
  };

  const serviceControl = fakeServiceControl([
    {
      serviceName: 'goodvibes-daemon',
      platform: 'systemd',
      installed: true,
      running: false,
      startSupported: true,
    } as ReturnType<DaemonServiceControl['snapshot']>[number],
  ]);

  const report = await runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    env: { OPENAI_API_KEY: 'fixture-openai-env' },
    fetchImpl,
    serviceControl,
    readLocalVoiceStatus: () => fakeVoiceStatus({ state: 'partial' }),
    now: () => 1_700_000_010_000,
  });

  expect(report.overall).toBe('needs-attention');
  expect(report.daemonHost.status).toBe('degraded');
  expect(report.daemonHost.state).toBe('stopped-but-installed');
  expect(report.daemonHost.shortestFix).toBe('goodvibes-daemon start-service');
  expect(report.agentKnowledge.status).toBe('degraded');
  expect(report.agentKnowledge.probed).toBe(false);
  expect(report.providerModel.status).toBe('degraded');
  expect(report.providerModel.unreadyFallbackModels).toEqual(['groq:llama-3.3-70b']);
  expect(report.channels.status).toBe('degraded');
  expect(report.channels.enabledCount).toBe(2);
  expect(report.channels.degradedCount).toBe(2);
  expect(report.voice.status).toBe('degraded');
  expect(report.voice.local.state).toBe('partial');

  const topics = report.nextSteps.map((step) => step.setupTopic).filter(Boolean);
  expect(topics).toContain('connect-daemon');
  expect(topics).toContain('sign-in');
  expect(topics).toContain('chat-apps');
  expect(topics).toContain('webhooks');
  expect(topics).toContain('devices-voice');

  // Verify Telegram polling mode does NOT trigger webhook issues when botToken is present
  invalidateAgentSetupPreflightCache();
  applyRuntimeConfigValue(configManager, 'surfaces.telegram.mode', 'polling');
  applyRuntimeConfigValue(configManager, 'surfaces.slack.enabled', false);
  const pollingReport = await runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    env: { OPENAI_API_KEY: 'fixture-openai-env' },
    fetchImpl,
    serviceControl,
    readLocalVoiceStatus: () => fakeVoiceStatus(),
    now: () => 1_700_000_011_000,
  });
  expect(pollingReport.channels.status).toBe('ready');
  expect(pollingReport.channels.readyCount).toBe(1);
});

test('unified preflight flags fail-closed Agent Knowledge 404 when daemon host is running and shares cache with inspectCliExternalRuntime', async () => {
  const { workingDirectory, homeDirectory, configManager } = createTestEnv('preflight-knowledge-404');
  writeOperatorToken(homeDirectory, 'test-operator-credential-local');
  applyRuntimeConfigValue(configManager, 'provider.model', 'openai:gpt-5.2');

  let knowledgeStatusCode = 404;
  const fetchImpl: PreflightFetchLike = async (url) => {
    if (url.endsWith('/api/goodvibes-agent/knowledge/status')) return jsonResponse(knowledgeStatusCode, { error: 'missing' });
    if (url.endsWith('/status')) return jsonResponse(200, { ok: true });
    return jsonResponse(404, {});
  };

  let clock = 1_700_000_020_000;
  const first = await runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    env: { OPENAI_API_KEY: 'fixture-openai-env' },
    fetchImpl,
    readLocalVoiceStatus: () => fakeVoiceStatus(),
    now: () => clock,
  });

  expect(first.daemonHost.state).toBe('running');
  expect(first.agentKnowledge.status).toBe('degraded');
  expect(first.agentKnowledge.kind).toBe('connected_host_route_unavailable');
  expect(first.nextSteps.some((step) => step.area === 'agent-knowledge' && step.cliCommand === 'goodvibes-agent compat')).toBe(true);

  // inspectCliExternalRuntime reuses the cached probe when fresh
  knowledgeStatusCode = 200;
  const cachedRuntime = await inspectCliExternalRuntime({
    configManager,
    homeDirectory,
    fetchImpl,
  });
  expect(cachedRuntime.agentKnowledge.ready).toBe(false);
  expect(peekAgentSetupPreflight({ configManager, workingDirectory, homeDirectory, now: () => clock })?.capturedAt).toBe(first.capturedAt);

  // Forcing refresh observes the updated host state
  clock += 100;
  const refreshed = await runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    env: { OPENAI_API_KEY: 'fixture-openai-env' },
    fetchImpl,
    readLocalVoiceStatus: () => fakeVoiceStatus(),
    force: true,
    now: () => clock,
  });
  expect(refreshed.agentKnowledge.status).toBe('ready');
  expect(refreshed.agentKnowledge.isolated).toBe(true);
});

test('setupPlaceHooks surfaces unified preflight overview before setup topics and renderOnboardingCliStatus includes it in text and JSON', async () => {
  const { workingDirectory, homeDirectory, configManager } = createTestEnv('preflight-setup-place');
  applyRuntimeConfigValue(configManager, 'provider.model', 'openai:gpt-5.2');

  const fetchImpl: PreflightFetchLike = async () => {
    throw new Error('ECONNREFUSED');
  };
  const runPreflight = (force = false) => runAgentSetupPreflight({
    configManager,
    workingDirectory,
    homeDirectory,
    env: {},
    fetchImpl,
    serviceControl: fakeServiceControl([]),
    readLocalVoiceStatus: () => fakeVoiceStatus(),
    force,
    now: () => 1_700_000_030_000,
  });

  const hooks = setupPlaceHooks(
    {
      program: 'agent',
      runs: {},
      elsewhere: (_id, label) => label,
      settings: () => configManager,
      preflight: {
        peek: () => peekAgentSetupPreflight({ configManager, workingDirectory, homeDirectory, now: () => 1_700_000_030_000 }),
        run: (_ctx, opts) => runPreflight(opts?.force === true),
        invalidate: invalidateAgentSetupPreflightCache,
      },
    },
    {},
    { openWhoDecides: async () => false },
  );

  // Initial synchronous read includes the readiness overview row first
  const initial = hooks.source.read() as readonly SetupPlaceItem[];
  expect(initial[0]?.id).toBe('preflight');
  expect(initial[0]?.label).toBe('Readiness overview');

  // Opening the preflight row forces a fresh preflight and returns the formatted report
  const opened = await hooks.open('preflight', async () => ({ ok: true, lines: [] }));
  expect(opened).toContain('GoodVibes Agent setup preflight');
  expect(opened).toContain('provider & model');
  expect(opened).toContain('daemon host');

  const report = await runPreflight(false);
  const textStatus = renderOnboardingCliStatus({
    configManager,
    workingDirectory,
    homeDirectory,
    selectedHost: 'http://127.0.0.1:3421',
    preflight: report,
    outputFormat: 'text',
  });
  expect(textStatus).toContain(formatAgentSetupPreflight(report));

  const jsonStatus = JSON.parse(renderOnboardingCliStatus({
    configManager,
    workingDirectory,
    homeDirectory,
    selectedHost: 'http://127.0.0.1:3421',
    preflight: report,
    outputFormat: 'json',
  })) as { readonly preflight?: { readonly overall?: string } };
  expect(jsonStatus.preflight?.overall).toBe('setup-required');
});
