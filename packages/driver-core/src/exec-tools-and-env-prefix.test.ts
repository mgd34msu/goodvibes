import { describe, expect, test } from 'bun:test';
import {
  buildClaudeHarnessEnv,
  buildCodexHarnessEnv,
  buildMuseHarnessEnv,
  buildOpenCodeHarnessEnv,
  buildProgramEnv,
  detectUnverifiableCommand,
} from './index.ts';

describe('Structured non-shell exec tools & the environment of external programs', () => {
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

  test('every program gets the user\'s variables, without those of the session GoodVibes was started from', () => {
    const ambient = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/tester',
      CLAUDECODE: '1',
      claude_code_session_id: 'outer-session',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '99999',
      GOODVIBES_TOKEN: 'gv-token-placeholder',
      SAFE_KEEP: 'ok',
    };

    const envs = [
      buildProgramEnv(ambient),
      buildCodexHarnessEnv(ambient),
      buildMuseHarnessEnv(ambient),
      buildOpenCodeHarnessEnv(ambient, 'a-strong-opencode-password-1234'),
      buildClaudeHarnessEnv(ambient),
    ];
    for (const env of envs) {
      expect(env['SAFE_KEEP']).toBe('ok');
      expect(env['CLAUDE_CODE_MAX_OUTPUT_TOKENS']).toBe('99999');
      expect(env['CLAUDECODE']).toBeUndefined();
      expect(env['claude_code_session_id']).toBeUndefined();
      expect(env['GOODVIBES_TOKEN']).toBeUndefined();
    }

    const claudeEnv = buildClaudeHarnessEnv(ambient);
    expect(claudeEnv['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');
    expect(claudeEnv['CLAUDE_CODE_DISABLE_AUTO_MEMORY']).toBeUndefined();
  });
});
