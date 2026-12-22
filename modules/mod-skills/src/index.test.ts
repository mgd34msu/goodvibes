import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillRegistry } from './index.ts';

describe('mod-skills', () => {
  test('discovers SKILL.md frontmatter packages and reads contained skill instructions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-skills-'));
    try {
      mkdirSync(join(dir, 'deploy'), { recursive: true });
      writeFileSync(
        join(dir, 'deploy', 'SKILL.md'),
        '---\nname: deploy-check\ndescription: Verify release checklist\n---\n# Steps\nRun tests.\n',
        'utf8',
      );
      const reg = new SkillRegistry();
      const discovered = reg.discoverInRoot(dir);
      expect(discovered.length).toBe(1);
      expect(discovered[0]?.id).toBe('deploy-check');
      expect(discovered[0]?.reviewState).toBe('approved');
      expect(discovered[0]?.enabled).toBe(true);
      expect(reg.read('deploy-check').content).toContain('Run tests.');
      // Explicit governance disable/reject still blocks reads unless allowUnapproved is set
      reg.setGovernance('deploy-check', { enabled: false });
      expect(() => reg.read('deploy-check')).toThrow(/disabled/i);
      expect(reg.read('deploy-check', { allowUnapproved: true }).content).toContain('Run tests.');
      reg.setGovernance('deploy-check', { enabled: true, reviewState: 'rejected' });
      expect(() => reg.read('deploy-check')).toThrow(/not approved/i);
      expect(reg.read('deploy-check', { allowUnapproved: true }).content).toContain('Run tests.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
