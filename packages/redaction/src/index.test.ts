import { describe, expect, test } from 'bun:test';
import { redactExportText, redactLocalText, redactValue } from './index.ts';

describe('@goodvibes/redaction 3-tier policy', () => {
  test('local tier keeps normal truncated JSON, Rust lifetimes, and /home/<user> intact while masking secrets & cards', () => {
    const truncatedJson = JSON.stringify({
      exitCode: 0,
      path: '/home/buzzkill/Projects/goodvibes-jev/src/main.rs',
      stdout: 'let a: \'static str = "hello"; ' + 'x'.repeat(600),
    }).slice(0, 512);
    const local = redactLocalText(truncatedJson);
    expect(local).not.toBe('[REDACTED]');
    expect(local).toContain('/home/buzzkill/Projects/goodvibes-jev/src/main.rs');
    expect(local).toContain("let a: 'static str");

    const ghToken = ['ghp_', 'a'.repeat(36)].join('');
    const skToken = ['sk-proj-', 'b'.repeat(28)].join('');
    const card = ['4111', '1111', '1111', '1111'].join('-');
    const mixed = `user=/home/buzzkill tok=${ghToken} key=${skToken} card=${card}`;
    const masked = redactLocalText(mixed);
    expect(masked).toContain('/home/buzzkill');
    expect(masked).not.toContain(ghToken);
    expect(masked).not.toContain(skToken);
    expect(masked).not.toContain(card);
    expect(masked).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(masked).toContain('[REDACTED_API_KEY]');
    expect(masked).toContain('[REDACTED_CARD]');
  });

  test('export tier anonymizes home directory, username, and owner-profile values', () => {
    const input = 'Opened /home/alice/repo for alice (alice@example.com)';
    const exported = redactExportText(input, {
      homeDirectory: '/home/alice',
      userName: 'alice',
      profileValues: ['alice@example.com'],
    });
    expect(exported).toContain('/home/[REDACTED]/repo');
    expect(exported).not.toContain('alice');
    expect(exported).toContain('[REDACTED_PROFILE]');
  });

  test('telemetry tier withholds free text while preserving numeric/boolean metadata', () => {
    const projected = redactValue(
      { ok: true, durationMs: 42, prompt: 'secret prompt', stdout: 'file contents', paymentCards: [{ expiry: '12/29' }] },
      'telemetry',
    ) as Record<string, unknown>;
    expect(projected['ok']).toBe(true);
    expect(projected['durationMs']).toBe(42);
    expect(projected['prompt']).toBe('[REDACTED_TEXT]');
    expect(projected['stdout']).toBe('[REDACTED_TEXT]');
    expect((projected['paymentCards'] as Array<Record<string, unknown>>)[0]?.['expiry']).toBe('[REDACTED]');
  });
});
