import { describe, expect, test } from 'bun:test';
import {
  buildClaudeHarnessEnv,
  buildCodexHarnessEnv,
  buildMuseHarnessEnv,
  buildOpenCodeAcpHarnessEnv,
  buildOpenCodeHarnessEnv,
  detectUnverifiableCommand,
  sanitizeSubscriptionCliEnv,
} from './index.ts';

describe('Structured non-shell exec tools & CLAUDE_CODE_* prefix env sanitization', () => {
  test('detectUnverifiableCommand accepts valid built-in structured non-shell exec tools while failing closed on missing/malformed payloads', () => {
    expect(detectUnverifiableCommand({ toolName: 'codemode', riskClass: 'exec', rawInput: { code: 'return 1 + 1;' } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'python_ptc', riskClass: 'exec', rawInput: { code: 'print(42)' } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'repl', riskClass: 'exec', rawInput: { mode: 'eval', expression: '2 + 2' } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'repl', riskClass: 'exec', rawInput: { mode: 'history' } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'delegate', riskClass: 'exec', rawInput: { title: 't', prompt: 'analyze' } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'bg_exec', riskClass: 'exec', rawInput: { action: 'list' } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'bg_exec', riskClass: 'exec', rawInput: { action: 'read', jobId: 'j1' } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'bg_exec', riskClass: 'exec', rawInput: { action: 'stop', jobId: 'j1' } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'workflows_run', riskClass: 'exec', rawInput: { workflowId: 'wf-1' } })).toBeUndefined();

    // Missing/empty required payloads still fail closed
    expect(detectUnverifiableCommand({ toolName: 'codemode', riskClass: 'exec', rawInput: { code: '   ' } })).toMatch(/missing verifiable command/i);
    expect(detectUnverifiableCommand({ toolName: 'python_ptc', riskClass: 'exec', rawInput: {} })).toMatch(/missing verifiable command/i);
    expect(detectUnverifiableCommand({ toolName: 'repl', riskClass: 'exec', rawInput: { mode: 'eval' } })).toMatch(/missing verifiable command/i);
    expect(detectUnverifiableCommand({ toolName: 'delegate', riskClass: 'exec', rawInput: { title: 't' } })).toMatch(/missing verifiable command/i);
    expect(detectUnverifiableCommand({ toolName: 'bg_exec', riskClass: 'exec', rawInput: { action: 'start' } })).toMatch(/missing verifiable command/i);
    expect(detectUnverifiableCommand({ toolName: 'workflows_run', riskClass: 'exec', rawInput: {} })).toMatch(/missing verifiable command/i);

    // Malformed command fields inside structured tool payloads STILL fail closed
    expect(detectUnverifiableCommand({ toolName: 'codemode', riskClass: 'exec', rawInput: { code: 'return 1;', command: ['rm', 123] } })).toMatch(/malformed/i);
    // Explicit shell kind or unknown external exec tool STILL requires a verifiable command
    expect(detectUnverifiableCommand({ toolName: 'codemode', riskClass: 'exec', kind: 'command', rawInput: { code: 'return 1;' } })).toMatch(/missing verifiable command/i);
    expect(detectUnverifiableCommand({ toolName: 'custom_runner', riskClass: 'exec', rawInput: { code: 'return 1;' } })).toMatch(/missing verifiable command/i);
  });

  test('strips ALL unlisted ambient CLAUDE_CODE_* and CLAUDECODE env vars across every harness sanitizer', () => {
    const ambient = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/tester',
      CLAUDECODE: '1',
      CLAUDE_CODE_UNLISTED_EXPERIMENT: 'enabled',
      claude_code_mixed_case_flag: 'true',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '99999',
      SAFE_KEEP: 'ok',
    };

    const subEnv = sanitizeSubscriptionCliEnv({
      ...ambient,
      CLAUDE_CODE_ENTRYPOINT: 'outer-claude-session',
    });
    expect(subEnv['SAFE_KEEP']).toBe('ok');
    expect(subEnv['CLAUDECODE']).toBeUndefined();
    expect(subEnv['CLAUDE_CODE_ENTRYPOINT']).toBeUndefined();
    expect(subEnv['CLAUDE_CODE_UNLISTED_EXPERIMENT']).toBeUndefined();
    expect(subEnv['claude_code_mixed_case_flag']).toBeUndefined();
    expect(subEnv['CLAUDE_CODE_MAX_OUTPUT_TOKENS']).toBeUndefined();

    // Explicit benign hygiene override is allowed, while unlisted CLAUDE_CODE_* overrides are still blocked
    const withBenignOverride = sanitizeSubscriptionCliEnv(ambient, [], {
      CLAUDE_CODE_ENTRYPOINT: 'goodvibes',
      CLAUDE_CODE_UNLISTED_OVERRIDE: 'blocked',
    });
    expect(withBenignOverride['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');
    expect(withBenignOverride['CLAUDE_CODE_UNLISTED_OVERRIDE']).toBeUndefined();

    const codexEnv = buildCodexHarnessEnv(ambient);
    expect(codexEnv['CLAUDE_CODE_UNLISTED_EXPERIMENT']).toBeUndefined();
    expect(codexEnv['claude_code_mixed_case_flag']).toBeUndefined();

    const museEnv = buildMuseHarnessEnv(ambient);
    expect(museEnv['CLAUDE_CODE_UNLISTED_EXPERIMENT']).toBeUndefined();

    const opencodeEnv = buildOpenCodeHarnessEnv(ambient, 'a-strong-opencode-password-1234');
    expect(opencodeEnv['SAFE_KEEP']).toBe('ok');
    expect(opencodeEnv['CLAUDECODE']).toBeUndefined();
    expect(opencodeEnv['CLAUDE_CODE_UNLISTED_EXPERIMENT']).toBeUndefined();
    expect(opencodeEnv['claude_code_mixed_case_flag']).toBeUndefined();

    const opencodeAcpEnv = buildOpenCodeAcpHarnessEnv(ambient);
    expect(opencodeAcpEnv['CLAUDE_CODE_UNLISTED_EXPERIMENT']).toBeUndefined();
    expect(opencodeAcpEnv['claude_code_mixed_case_flag']).toBeUndefined();

    // Claude harness strips ambient unlisted CLAUDE_CODE_* while still setting its 4 controlled hygiene switches
    const claudeEnv = buildClaudeHarnessEnv(ambient);
    expect(claudeEnv['CLAUDE_CODE_UNLISTED_EXPERIMENT']).toBeUndefined();
    expect(claudeEnv['claude_code_mixed_case_flag']).toBeUndefined();
    expect(claudeEnv['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');
    expect(claudeEnv['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBe('1');
  });
});
