import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { choiceAnswer, fakePort, noulAnswer } from '@goodvibes/judgment/testing';
import {
  LINUX_MANAGED_POLICY_PATH,
  MACOS_MANAGED_JSON_PATH,
  MACOS_MANAGED_PLIST_PATH,
  ManagedPolicyError,
  PolicyGate,
  WINDOWS_MANAGED_POLICY_PATH,
  applyManagedPolicyToAutonomyLevel,
  applyManagedPolicyToPermissionMode,
  createJudgmentPolicyEvaluator,
  getManagedPolicyPaths,
  isDriverAllowedByManagedPolicy,
  loadManagedPolicy,
  loadManagedPolicyWithSource,
  parseXmlPlist,
  resolveAutonomousAction,
  type ManagedPolicy,
} from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeStubPort(overrides: Readonly<Record<string, number | string>>) {
  const { port } = fakePort((name, question) => {
    if (question.type === 'choice') {
      const opts = Object.keys(question.criteria);
      const exact = overrides[name];
      const suffix = overrides[name.split('__').pop() ?? ''];
      const pick =
        typeof exact === 'string' && opts.includes(exact)
          ? exact
          : typeof suffix === 'string' && opts.includes(suffix)
            ? suffix
            : opts[0]!;
      return choiceAnswer(question, pick, 0.98);
    }
    const exact = overrides[name];
    if (typeof exact === 'number') return noulAnswer(exact);
    const suffix = overrides[name.split('__').pop() ?? ''];
    if (typeof suffix === 'number') return noulAnswer(suffix);
    return noulAnswer(0.01);
  });
  return port;
}

describe('OS-native ManagedPolicy loader & fail-closed validation', () => {
  test('returns canonical admin-owned OS paths per platform and null when absent', () => {
    expect(getManagedPolicyPaths('linux')).toEqual([LINUX_MANAGED_POLICY_PATH]);
    expect(getManagedPolicyPaths('darwin')).toEqual([MACOS_MANAGED_PLIST_PATH, MACOS_MANAGED_JSON_PATH]);
    expect(getManagedPolicyPaths('win32')).toEqual([WINDOWS_MANAGED_POLICY_PATH]);

    const dir = makeTempDir('gv-mp-missing-');
    try {
      expect(loadManagedPolicy({ policyPath: join(dir, 'does-not-exist.json') })).toBeNull();
      expect(loadManagedPolicyWithSource({ candidatePaths: [join(dir, 'a.plist'), join(dir, 'b.json')] })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('loads valid JSON policy and enforces strict schema (rejecting unknown top-level and nested keys fail-closed)', () => {
    const dir = makeTempDir('gv-mp-json-');
    try {
      const validPath = join(dir, 'policy.json');
      writeFileSync(
        validPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: 'Acme Corp',
          supportUrl: 'https://security.acme.example/goodvibes',
          limits: {
            maxAutonomyLevel: 'medium',
            maxPermissionMode: 'jev-decides',
            allowedDrivers: ['native', 'claude-code'],
            allowRemoteAccess: false,
            allowLocalBrowser: false,
            allowThirdPartyPlugins: false,
            requireOsContainment: true,
          },
          lockedSettings: {
            telemetry: false,
            theme: 'corporate',
          },
        }),
        'utf8',
      );
      const loaded = loadManagedPolicyWithSource({ policyPath: validPath });
      expect(loaded).not.toBeNull();
      expect(loaded!.format).toBe('json');
      expect(loaded!.sourcePath).toBe(validPath);
      expect(loaded!.policy.organization).toBe('Acme Corp');
      expect(loaded!.policy.limits?.requireOsContainment).toBe(true);
      expect(isDriverAllowedByManagedPolicy('native', loaded!.policy)).toBe(true);
      expect(isDriverAllowedByManagedPolicy('codex', loaded!.policy)).toBe(false);

      // Unknown top-level key MUST fail closed
      const unknownTopPath = join(dir, 'unknown-top.json');
      writeFileSync(
        unknownTopPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: 'Acme Corp',
          futureEnterpriseKillSwitch: true,
        }),
        'utf8',
      );
      expect(() => loadManagedPolicy({ policyPath: unknownTopPath })).toThrow(ManagedPolicyError);
      try {
        loadManagedPolicy({ policyPath: unknownTopPath });
      } catch (err) {
        expect(err).toBeInstanceOf(ManagedPolicyError);
        expect((err as ManagedPolicyError).code).toBe('SCHEMA_VALIDATION_FAILED');
      }

      // Unknown nested key in `limits` MUST fail closed
      const unknownLimitPath = join(dir, 'unknown-limit.json');
      writeFileSync(
        unknownLimitPath,
        JSON.stringify({
          schemaVersion: 1,
          organization: 'Acme Corp',
          limits: {
            maxPermissionMode: 'ask',
            disallowOutboundEmail: true,
          },
        }),
        'utf8',
      );
      expect(() => loadManagedPolicy({ policyPath: unknownLimitPath })).toThrow(ManagedPolicyError);

      // Unsupported future schemaVersion MUST fail closed
      const v2Path = join(dir, 'v2.json');
      writeFileSync(v2Path, JSON.stringify({ schemaVersion: 2, organization: 'Acme Corp' }), 'utf8');
      expect(() => loadManagedPolicy({ policyPath: v2Path })).toThrow(ManagedPolicyError);

      // Malformed JSON MUST fail closed
      const badJsonPath = join(dir, 'bad.json');
      writeFileSync(badJsonPath, '{ not valid json', 'utf8');
      expect(() => loadManagedPolicy({ policyPath: badJsonPath })).toThrow(ManagedPolicyError);

      // Directory at policy path MUST fail closed
      const dirPath = join(dir, 'policy-dir');
      mkdirSync(dirPath);
      expect(() => loadManagedPolicy({ policyPath: dirPath })).toThrow(ManagedPolicyError);

      // Oversized file MUST fail closed
      const bigPath = join(dir, 'big.json');
      writeFileSync(bigPath, JSON.stringify({ schemaVersion: 1, organization: 'A'.repeat(4096) }), 'utf8');
      expect(() => loadManagedPolicy({ policyPath: bigPath, maxBytes: 256 })).toThrow(ManagedPolicyError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('parses macOS XML plist in pure TypeScript and fails closed on binary plist, XXE, duplicate keys, or unknown keys', () => {
    const dir = makeTempDir('gv-mp-plist-');
    try {
      const plistPath = join(dir, 'com.goodvibes.app.plist');
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Managed by Enterprise MDM -->
<plist version="1.0">
  <dict>
    <key>schemaVersion</key>
    <integer>1</integer>
    <key>organization</key>
    <string>Acme &amp; Co.</string>
    <key>supportUrl</key>
    <string>https://it.acme.example/help?a=1&amp;b=2</string>
    <key>limits</key>
    <dict>
      <key>maxAutonomyLevel</key>
      <string>low</string>
      <key>maxPermissionMode</key>
      <string>ask</string>
      <key>allowedDrivers</key>
      <array>
        <string>native</string>
        <string>claude-code</string>
      </array>
      <key>allowRemoteAccess</key>
      <false/>
      <key>allowLocalBrowser</key>
      <false/>
      <key>allowThirdPartyPlugins</key>
      <false/>
      <key>requireOsContainment</key>
      <true/>
    </dict>
    <key>lockedSettings</key>
    <dict>
      <key>emptyNote</key>
      <string/>
      <key>emptyList</key>
      <array/>
      <key>ratio</key>
      <real>0.75</real>
    </dict>
  </dict>
</plist>`;
      writeFileSync(plistPath, xml, 'utf8');

      const loaded = loadManagedPolicyWithSource({ policyPath: plistPath });
      expect(loaded).not.toBeNull();
      expect(loaded!.format).toBe('plist');
      expect(loaded!.policy).toEqual({
        schemaVersion: 1,
        organization: 'Acme & Co.',
        supportUrl: 'https://it.acme.example/help?a=1&b=2',
        limits: {
          maxAutonomyLevel: 'low',
          maxPermissionMode: 'ask',
          allowedDrivers: ['native', 'claude-code'],
          allowRemoteAccess: false,
          allowLocalBrowser: false,
          allowThirdPartyPlugins: false,
          requireOsContainment: true,
        },
        lockedSettings: {
          emptyNote: '',
          emptyList: [],
          ratio: 0.75,
        },
      });

      // Candidate ordering: first existing path (plist before json) wins
      const fallbackJsonPath = join(dir, 'policy.json');
      writeFileSync(fallbackJsonPath, JSON.stringify({ schemaVersion: 1, organization: 'Fallback Org' }), 'utf8');
      const ordered = loadManagedPolicyWithSource({ candidatePaths: [plistPath, fallbackJsonPath] });
      expect(ordered?.policy.organization).toBe('Acme & Co.');

      // Binary plist MUST fail closed with UNSUPPORTED_BINARY_PLIST
      const binPlistPath = join(dir, 'binary.plist');
      writeFileSync(binPlistPath, Buffer.from('bplist00\x00\x01\x02\x03'));
      try {
        loadManagedPolicy({ policyPath: binPlistPath });
        throw new Error('Expected binary plist to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ManagedPolicyError);
        expect((err as ManagedPolicyError).code).toBe('UNSUPPORTED_BINARY_PLIST');
      }

      // XXE / internal DTD entity declaration MUST fail closed
      expect(() =>
        parseXmlPlist('<!DOCTYPE plist [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><plist><dict/></plist>'),
      ).toThrow(ManagedPolicyError);

      // Duplicate key MUST fail closed
      expect(() =>
        parseXmlPlist('<plist version="1.0"><dict><key>a</key><integer>1</integer><key>a</key><integer>2</integer></dict></plist>'),
      ).toThrow(ManagedPolicyError);

      // Prototype-polluting key MUST fail closed
      expect(() =>
        parseXmlPlist('<plist version="1.0"><dict><key>__proto__</key><dict/></dict></plist>'),
      ).toThrow(ManagedPolicyError);

      // Unknown key in XML plist MUST fail closed via strict schema
      const unknownPlistPath = join(dir, 'unknown.plist');
      writeFileSync(
        unknownPlistPath,
        '<plist version="1.0"><dict><key>schemaVersion</key><integer>1</integer><key>organization</key><string>Acme</string><key>unknownKey</key><true/></dict></plist>',
        'utf8',
      );
      expect(() => loadManagedPolicy({ policyPath: unknownPlistPath })).toThrow(ManagedPolicyError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ManagedPolicy ceiling clamping & PolicyGate enforcement', () => {
  test('clamps PermissionMode and AutonomyLevel symmetrically using the strictest ceiling', () => {
    const modeCapPolicy: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Acme',
      limits: { maxPermissionMode: 'ask' },
    };
    expect(applyManagedPolicyToPermissionMode('yolo', modeCapPolicy)).toBe('ask');
    expect(applyManagedPolicyToPermissionMode('just-vibes', modeCapPolicy)).toBe('ask');
    expect(applyManagedPolicyToPermissionMode('jev-decides', modeCapPolicy)).toBe('ask');
    expect(applyManagedPolicyToPermissionMode('ask', modeCapPolicy)).toBe('ask');
    expect(applyManagedPolicyToPermissionMode('plan', modeCapPolicy)).toBe('plan');
    // Cross-clamp autonomy level from maxPermissionMode
    expect(applyManagedPolicyToAutonomyLevel('yolo', modeCapPolicy)).toBe('low');
    expect(applyManagedPolicyToAutonomyLevel('high', modeCapPolicy)).toBe('low');
    expect(applyManagedPolicyToAutonomyLevel('off', modeCapPolicy)).toBe('off');

    const autonomyCapPolicy: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Acme',
      limits: { maxAutonomyLevel: 'medium' },
    };
    expect(applyManagedPolicyToAutonomyLevel('yolo', autonomyCapPolicy)).toBe('medium');
    expect(applyManagedPolicyToAutonomyLevel('high', autonomyCapPolicy)).toBe('medium');
    expect(applyManagedPolicyToAutonomyLevel('low', autonomyCapPolicy)).toBe('low');
    // Cross-clamp permission mode from maxAutonomyLevel
    expect(applyManagedPolicyToPermissionMode('yolo', autonomyCapPolicy)).toBe('jev-decides');
    expect(applyManagedPolicyToPermissionMode('just-vibes', autonomyCapPolicy)).toBe('jev-decides');
    expect(applyManagedPolicyToPermissionMode('ask', autonomyCapPolicy)).toBe('ask');

    // When both are set, the stricter ceiling wins
    const dualCapPolicy: ManagedPolicy = {
      schemaVersion: 1,
      organization: 'Acme',
      limits: { maxAutonomyLevel: 'high', maxPermissionMode: 'plan' },
    };
    expect(applyManagedPolicyToPermissionMode('yolo', dualCapPolicy)).toBe('plan');
    expect(applyManagedPolicyToAutonomyLevel('yolo', dualCapPolicy)).toBe('off');

    // Null/undefined policy is a no-op
    expect(applyManagedPolicyToPermissionMode('yolo', null)).toBe('yolo');
    expect(applyManagedPolicyToAutonomyLevel('yolo', undefined)).toBe('yolo');
  });

  test('PolicyGate enforces maxPermissionMode, maxAutonomyLevel, and requireOsContainment even when caller requests yolo', async () => {
    const ws = makeTempDir('gv-mp-gate-');
    try {
      const askCappedGate = new PolicyGate({
        managedPolicy: {
          schemaVersion: 1,
          organization: 'Acme Corp',
          limits: { maxPermissionMode: 'ask', requireOsContainment: true },
        },
      });
      expect(askCappedGate.clampPermissionMode('yolo')).toBe('ask');
      expect(askCappedGate.clampAutonomyLevel('max')).toBe('low');
      expect(askCappedGate.requiresOsContainment()).toBe(true);

      // Caller requests YOLO mode for write -> clamped to `ask`, never auto-allowed!
      const writeDecision = await askCappedGate.evaluate({
        sessionId: 's1',
        workspaceRoot: ws,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Write file',
        targetPaths: ['app.ts'],
        mode: 'yolo',
      });
      expect(writeDecision.action).toBe('ask');

      // Explicit unsandboxed exec under requireOsContainment -> denied fail-closed
      const unsandboxedExec = await askCappedGate.evaluate({
        sessionId: 's1',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run echo',
        command: 'echo hello',
        sandboxed: false,
        mode: 'yolo',
      });
      expect(unsandboxedExec.action).toBe('deny');
      expect(unsandboxedExec.reason).toContain('requires OS sandbox containment');

      // Plan-capped via maxAutonomyLevel: 'off' blocks writes & mutating execs even when requesting just-vibes/yolo
      const offCappedGate = new PolicyGate({
        managedPolicy: {
          schemaVersion: 1,
          organization: 'Strict Corp',
          limits: { maxAutonomyLevel: 'off' },
        },
      });
      const blockedWrite = await offCappedGate.evaluate({
        sessionId: 's2',
        workspaceRoot: ws,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Write file',
        targetPaths: ['app.ts'],
        mode: 'yolo',
      });
      expect(blockedWrite.action).toBe('deny');
      expect(blockedWrite.reason).toContain('Plan mode');

      // resolveAutonomousAction clamps `autonomous` profile down to `assisted` when maxAutonomyLevel is `medium`
      const medPolicy: ManagedPolicy = {
        schemaVersion: 1,
        organization: 'Acme Corp',
        limits: { maxAutonomyLevel: 'medium' },
      };
      const autoProceedPort = makeStubPort({
        disposition: 'proceed',
        refuse: 0.01,
      });
      const resolution = await resolveAutonomousAction(
        {
          sessionId: 's3',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Run build',
          command: 'bun run build',
          mode: 'jev-decides',
        },
        { action: 'ask', reason: 'Uncertain command', decidedBy: 'jev' },
        { profile: 'autonomous', port: autoProceedPort, managedPolicy: medPolicy },
      );
      expect(resolution.kind).toBe('ask');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe('isolateNetwork propagation from fusedExecGateBattery through evaluator -> PolicyGate -> AutonomyResolution', () => {
  test('surfaces isolateNetwork: true when sandboxNeeds.needsNetwork is false and isolateNetwork: false when needsNetwork is true', async () => {
    const ws = makeTempDir('gv-net-prop-');
    try {
      const noNetPort = makeStubPort({
        workspace_dev: 0.99,
        needsNetwork: 0.02,
      });
      const gateNoNet = new PolicyGate({ jev: createJudgmentPolicyEvaluator(noNetPort) });
      const decNoNet = await gateNoNet.evaluate({
        sessionId: 's-net-1',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run unit tests',
        command: 'bun test ./math.test.ts',
        sandboxed: true,
        mode: 'jev-decides',
      });
      expect(decNoNet.action).toBe('allow');
      if (decNoNet.action === 'allow') {
        expect(decNoNet.isolateNetwork).toBe(true);
      }
      const actNoNet = await resolveAutonomousAction(
        {
          sessionId: 's-net-1',
          workspaceRoot: ws,
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Run unit tests',
          command: 'bun test ./math.test.ts',
          sandboxed: true,
          mode: 'jev-decides',
        },
        decNoNet,
        { profile: 'assisted' },
      );
      expect(actNoNet.kind).toBe('act');
      if (actNoNet.kind === 'act') {
        expect(actNoNet.isolateNetwork).toBe(true);
      }

      const yesNetPort = makeStubPort({
        workspace_dev: 0.99,
        needsNetwork: 0.98,
      });
      const gateYesNet = new PolicyGate({ jev: createJudgmentPolicyEvaluator(yesNetPort) });
      const decYesNet = await gateYesNet.evaluate({
        sessionId: 's-net-2',
        workspaceRoot: ws,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Install npm deps',
        command: 'bun install',
        sandboxed: true,
        mode: 'jev-decides',
      });
      expect(decYesNet.action).toBe('allow');
      if (decYesNet.action === 'allow') {
        expect(decYesNet.isolateNetwork).toBe(false);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
