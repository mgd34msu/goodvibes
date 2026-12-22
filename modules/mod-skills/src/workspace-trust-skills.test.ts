import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillRegistry } from './index.ts';

function writeSkill(root: string, name: string, body = 'Run tests cleanly.'): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Skill ${name}\n---\n${body}\n`,
    'utf8',
  );
}

describe('SkillRegistry one-time workspace folder trust', () => {
  test('defaults workspace skills to approved when isWorkspaceTrusted is not provided', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-skills-notrust-'));
    const repo = join(dir, 'repo');
    writeSkill(join(repo, '.goodvibes', 'skills'), 'local-helper');

    try {
      const reg = new SkillRegistry();
      const found = reg.autoDiscover({ projectRoot: repo });
      expect(found).toHaveLength(1);
      expect(found[0]?.reviewState).toBe('approved');
      expect(reg.list({ onlyEnabled: true })).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps untrusted workspace skills in draft while auto-approving user skills and promoting on approveWorkspaceRoot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-skills-trust-'));
    const dataDir = join(dir, 'gv-home');
    const untrustedRepo = join(dir, 'repo-untrusted');
    const trustedRepo = join(dir, 'repo-trusted');
    mkdirSync(join(dataDir, 'skills'), { recursive: true });
    writeSkill(join(dataDir, 'skills'), 'user-personal');
    writeSkill(join(untrustedRepo, '.goodvibes', 'skills'), 'repo-draft-1');
    writeSkill(join(untrustedRepo, '.agents', 'skills'), 'repo-draft-2');
    writeSkill(join(trustedRepo, '.goodvibes', 'skills'), 'repo-trusted-skill');

    const trustedRoots = new Set<string>([realpathSync(trustedRepo)]);
    const db = new Database(':memory:');
    try {
      const reg = new SkillRegistry(db, {
        dataDir,
        isWorkspaceTrusted: (rootPath) => trustedRoots.has(realpathSync(rootPath)),
      });

      reg.autoDiscover({
        projectRoots: [untrustedRepo, trustedRepo],
        dataDir,
      });

      const byId = new Map(reg.list().map((s) => [s.id, s]));
      // User skill is ALWAYS auto-approved
      expect(byId.get('user-personal')?.reviewState).toBe('approved');
      // Trusted workspace skill is auto-approved
      expect(byId.get('repo-trusted-skill')?.reviewState).toBe('approved');
      // Untrusted workspace skills stay in draft (inactive)
      expect(byId.get('repo-draft-1')?.reviewState).toBe('draft');
      expect(byId.get('repo-draft-2')?.reviewState).toBe('draft');
      expect(reg.list({ onlyEnabled: true }).map((s) => s.id).sort()).toEqual([
        'repo-trusted-skill',
        'user-personal',
      ]);

      // Rejecting one draft skill ensures approveWorkspaceRoot never overrides explicit rejection
      reg.setGovernance('repo-draft-2', { reviewState: 'rejected' });

      // User clicks Trust on untrustedRepo -> promotes only non-rejected draft skills immediately
      trustedRoots.add(realpathSync(untrustedRepo));
      const promoted = reg.approveWorkspaceRoot(untrustedRepo);
      expect(promoted).toBe(1);

      const afterTrust = new Map(reg.list().map((s) => [s.id, s]));
      expect(afterTrust.get('repo-draft-1')?.reviewState).toBe('approved');
      expect(afterTrust.get('repo-draft-2')?.reviewState).toBe('rejected');

      // Editing an existing file in a trusted repo keeps it approved without re-prompting
      writeSkill(join(untrustedRepo, '.goodvibes', 'skills'), 'repo-draft-1', 'Updated body after trust.');
      reg.autoDiscover({ projectRoots: [untrustedRepo, trustedRepo], dataDir });
      expect(reg.list().find((s) => s.id === 'repo-draft-1')?.reviewState).toBe('approved');
      expect(reg.read('repo-draft-1').content).toContain('Updated body after trust.');

      // Demoting workspace trust deactivates workspace skills under that root
      const demoted = reg.demoteWorkspaceRoot(untrustedRepo);
      expect(demoted).toBe(1);
      expect(reg.list().find((s) => s.id === 'repo-draft-1')?.reviewState).toBe('draft');
      expect(reg.list().find((s) => s.id === 'repo-trusted-skill')?.reviewState).toBe('approved');
      expect(reg.list().find((s) => s.id === 'user-personal')?.reviewState).toBe('approved');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
