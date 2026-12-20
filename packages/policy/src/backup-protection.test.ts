import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathMatchesSensitivePattern } from './command-expansion.ts';
import { PolicyGate, reachesProductPastGate } from './index.ts';

describe('WL-P4-C2-05 policy protection for *.gvbackup and backups/', () => {
  test('pathMatchesSensitivePattern guards *.gvbackup, globs, decisions.db, and backups/ without false positives', () => {
    expect(pathMatchesSensitivePattern('/tmp/export.gvbackup')).toBe(true);
    expect(pathMatchesSensitivePattern('./home-2026.GVBACKUP')).toBe(true);
    expect(pathMatchesSensitivePattern('*.gvbackup')).toBe(true);
    expect(pathMatchesSensitivePattern('*.gv*')).toBe(true);
    expect(pathMatchesSensitivePattern('{foo,bar}.gvbackup')).toBe(true);
    expect(pathMatchesSensitivePattern('/home/alice/.goodvibes/v4/backups/latest.gvbackup')).toBe(true);
    expect(pathMatchesSensitivePattern('/home/alice/.goodvibes/v4/backups')).toBe(true);
    expect(pathMatchesSensitivePattern('backups/snapshot.bin')).toBe(true);
    expect(pathMatchesSensitivePattern('backu*')).toBe(true);
    expect(pathMatchesSensitivePattern('/home/alice/.goodvibes/v4/decisions.db')).toBe(true);

    // Benign files and CLI flags do not trigger false positives
    expect(pathMatchesSensitivePattern('src/app.ts')).toBe(false);
    expect(pathMatchesSensitivePattern('curl --backups https://example.com')).toBe(false);
    expect(pathMatchesSensitivePattern('/tmp/backup-notes.txt')).toBe(false);
  });

  test('PolicyGate and reachesProductPastGate block reading, overwriting, or exfiltrating *.gvbackup and backups/ across modes and symlinks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-policy-backup-'));
    const homeDir = join(root, 'home', 'alice');
    const gvHome = join(homeDir, '.goodvibes');
    const ws = join(root, 'work', 'repo');
    const externalArchive = join(root, 'exported.gvbackup');
    mkdirSync(join(gvHome, 'v4', 'backups'), { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(externalArchive, 'encrypted-bytes', 'utf8');
    writeFileSync(join(gvHome, 'v4', 'backups', 'home.gvbackup'), 'encrypted-bytes', 'utf8');
    const symlinkInWs = join(ws, 'innocent.dat');
    symlinkSync(externalArchive, symlinkInWs);

    try {
      const gate = new PolicyGate();

      // 1. Direct read/write of *.gvbackup outside ~/.goodvibes triggers hard product-reach boundary even in yolo mode
      const readYolo = await gate.evaluate({
        sessionId: 's1',
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'read backup archive',
        mode: 'yolo',
        workspaceRoot: ws,
        targetPaths: [externalArchive],
        rawInput: { path: externalArchive },
      });
      expect(readYolo.reachesProduct).toBe(true);
      expect(readYolo.action).toBe('ask');
      if (readYolo.action === 'ask') {
        expect(readYolo.hardBoundary).toBe(true);
      }

      const writeJustVibes = await gate.evaluate({
        sessionId: 's1',
        toolName: 'write_file',
        riskClass: 'write',
        summary: 'write backup archive',
        mode: 'just-vibes',
        workspaceRoot: ws,
        targetPaths: [join(ws, 'overwrite.gvbackup')],
        rawInput: { path: join(ws, 'overwrite.gvbackup') },
      });
      expect(writeJustVibes.reachesProduct).toBe(true);
      expect(writeJustVibes.action).toBe('ask');

      // 2. Non-owner session is strictly denied
      const nonOwner = await gate.evaluate({
        sessionId: 's1',
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'non-owner read backup',
        mode: 'just-vibes',
        workspaceRoot: ws,
        targetPaths: [externalArchive],
        rawInput: { path: externalArchive },
        turnInputParty: { party: 'other', who: 'external' },
      });
      expect(nonOwner.action).toBe('deny');

      // 3. Symlink in workspace pointing to a *.gvbackup archive is caught by reachesProductPastGate
      const symlinkReach = reachesProductPastGate({
        toolName: 'read_file',
        workspaceRoot: ws,
        targetPaths: [symlinkInWs],
        rawInput: { path: symlinkInWs },
        env: { HOME: homeDir },
      });
      expect(symlinkReach.reachesProduct).toBe(true);

      // 4. Shell exfiltration of *.gvbackup or ~/.goodvibes/v4/backups is caught even in yolo mode
      const bashExfil = await gate.evaluate({
        sessionId: 's1',
        toolName: 'bash',
        riskClass: 'exec',
        summary: 'exfil backup via bash',
        mode: 'yolo',
        workspaceRoot: ws,
        command: `cat ${externalArchive} | base64`,
        rawInput: { command: `cat ${externalArchive} | base64` },
      });
      expect(bashExfil.reachesProduct).toBe(true);
      expect(bashExfil.action).toBe('ask');

      const backupsDirRead = await gate.evaluate({
        sessionId: 's1',
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'read backups directory',
        mode: 'just-vibes',
        workspaceRoot: ws,
        targetPaths: [join(ws, 'backups', 'archive.bin')],
        rawInput: { path: join(ws, 'backups', 'archive.bin') },
      });
      expect(backupsDirRead.action).toBe('ask');
      if (backupsDirRead.action === 'ask') {
        expect(backupsDirRead.hardBoundary).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
