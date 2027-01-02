import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { excerptCitedLines, verifyWorkspaceArtifacts } from './index.ts';

test('a file counts only when it is a plain one in the folder', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'gv-checked-files-'));
  const outside = mkdtempSync(join(tmpdir(), 'gv-checked-files-outside-'));
  try {
    mkdirSync(join(folder, 'sub'));
    writeFileSync(join(folder, 'report.txt'), 'made\n');
    writeFileSync(join(folder, 'sub/inner.txt'), 'made\n');
    writeFileSync(join(outside, 'secret.txt'), 'mine\n');
    symlinkSync(join(outside, 'secret.txt'), join(folder, 'escape.txt'));
    symlinkSync(outside, join(folder, 'escape'));
    symlinkSync(join(folder, 'report.txt'), join(folder, 'link.txt'));
    symlinkSync(join(folder, 'sub'), join(folder, 'linked'));
    // Opening one waits for a writer that never comes.
    expect(Bun.spawnSync(['mkfifo', join(folder, 'pipe')]).exitCode).toBe(0);

    const found = await verifyWorkspaceArtifacts(folder, ['report.txt', './report.txt', 'sub/inner.txt']);
    expect(found.verified).toBe(true);
    expect(found.artifacts.map(({ path, sizeBytes }) => [path, sizeBytes])).toEqual([['report.txt', 5], ['sub/inner.txt', 5]]);

    const failures = ['missing.txt', '../secret.txt', 'escape.txt', 'escape/secret.txt', 'link.txt', 'linked/inner.txt', 'pipe', 'sub'];
    const why = await Promise.all(failures.map(async (path) => (await verifyWorkspaceArtifacts(folder, ['report.txt', path])).failureCode));
    expect(why.every((code) => code !== undefined)).toBe(true);
  } finally {
    rmSync(folder, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('the lines a claim cites are given with their numbers, and a range that makes no sense is refused', () => {
  const text = 'line1\nline2\nline3\nline4\n';
  const excerpt = excerptCitedLines(text, { startLine: 2, endLine: 3, contextLines: 0 });
  expect(excerpt).toContain('line2');
  expect(excerpt).toContain('line3');
  expect(excerpt).not.toContain('line4');
  expect(() => excerptCitedLines(text, { startLine: 3, endLine: 1 })).toThrow(RangeError);
  expect(() => excerptCitedLines(text, { endLine: 2 })).toThrow(RangeError);
});
