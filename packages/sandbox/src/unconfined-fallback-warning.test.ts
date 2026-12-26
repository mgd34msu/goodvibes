import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectContainmentCapabilities,
  spawnContainedProcess,
} from './index.ts';

describe('Unconfined fallback warnings & public suffix metadata', () => {
  test('spawnContainedProcess emits console.warn fallback when no OS containment is available and no callback is supplied', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'gv-sb-warn-'));
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(' '));
    };

    try {
      const caps = detectContainmentCapabilities();
      const proc = spawnContainedProcess([process.execPath, '-e', 'process.exit(0)'], {
        cwd: ws,
        sandboxPolicy: 'contain',
        boundary: 'host-allowed',
      });
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);

      if (caps.preferredBackend === 'none') {
        expect(proc.containmentStatus).toBe('unavailable');
        expect(proc.containmentWarning).toBeDefined();
        expect(warnings.some((w) => w.includes('[goodvibes:sandbox]') && w.includes('There is no sandbox'))).toBe(true);
      } else {
        expect(proc.containmentStatus).toBe('active');
        expect(proc.containmentWarning).toBeUndefined();
      }
    } finally {
      console.warn = origWarn;
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('public-suffix-data.ts header accurately documents vendored snapshot without nonexistent script/workflow references', () => {
    const header = readFileSync(
      join(import.meta.dir, 'generated', 'public-suffix-data.ts'),
      'utf8',
    ).slice(0, 600);
    expect(header).toContain('Vendored Mozilla Public Suffix List snapshot');
    expect(header).toContain('packages/sandbox/src/public-suffix.ts');
    expect(header).not.toContain('scripts/generate-public-suffix-data.ts');
    expect(header).not.toContain('weekly Public Suffix Drift workflow');
  });
});
