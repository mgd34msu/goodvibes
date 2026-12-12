import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillRegistry, parseSkillFrontmatter } from './index.ts';

describe('mod-skills Milestone I parity', () => {
  test('progressive disclosure frontmatter, flat & folder skills, multi-root precedence, secret guard, readiness, and bundles', () => {
    const fm = parseSkillFrontmatter([
      '---',
      'name: deploy-k8s',
      'description: Deploy Kubernetes workloads safely',
      'triggers: [deploy, kubectl]',
      'tags:',
      '  - infra',
      '  - k8s',
      'requiresEnv: [KUBECONFIG]',
      'requiresCommands: [kubectl, nonexistent_bin_xyz]',
      '---',
      '# Deploy steps',
    ].join('\n'));
    expect(fm.name).toBe('deploy-k8s');
    expect(fm.triggers).toEqual(['deploy', 'kubectl']);
    expect(fm.tags).toEqual(['infra', 'k8s']);
    expect(fm.requiresEnv).toEqual(['KUBECONFIG']);
    expect(fm.requiresCommands).toEqual(['kubectl', 'nonexistent_bin_xyz']);

    const rootA = mkdtempSync(join(tmpdir(), 'gv-skill-ws-'));
    const rootB = mkdtempSync(join(tmpdir(), 'gv-skill-usr-'));
    const db = new Database(':memory:');
    try {
      // Workspace root has folder skill `deploy-k8s/SKILL.md` AND flat `lint.md`
      mkdirSync(join(rootA, 'deploy-k8s'), { recursive: true });
      writeFileSync(join(rootA, 'deploy-k8s', 'SKILL.md'), '---\nname: deploy-k8s\ndescription: Workspace override\nrequiresEnv: [MY_REQ_ENV]\nrequiresCommands: [sh]\n---\nWorkspace body');
      writeFileSync(join(rootA, 'lint.md'), '---\nname: lint\ndescription: Run repo linter\n---\nLint body');

      // Lower-precedence user root tries to redefine `deploy-k8s` -> workspace MUST win!
      mkdirSync(join(rootB, 'deploy-k8s'), { recursive: true });
      writeFileSync(join(rootB, 'deploy-k8s', 'SKILL.md'), '---\nname: deploy-k8s\ndescription: Lower-tier shadow\n---\nShadow body');

      const reg = new SkillRegistry(db);
      reg.discoverInRoots([
        { dir: rootA, tier: 'workspace' },
        { dir: rootB, tier: 'user' },
      ]);

      const wsSkill = reg.list().find((s) => s.id === 'deploy-k8s');
      expect(wsSkill?.description).toBe('Workspace override');
      expect(wsSkill?.sourceTier).toBe('workspace');
      expect(reg.list().some((s) => s.id === 'lint')).toBe(true);

      // Readiness check
      const notReady = reg.checkReadiness('deploy-k8s', {}, () => '/bin/sh');
      expect(notReady.ready).toBe(false);
      expect(notReady.missingEnv).toEqual(['MY_REQ_ENV']);
      const ready = reg.checkReadiness('deploy-k8s', { MY_REQ_ENV: '1' }, () => '/bin/sh');
      expect(ready.ready).toBe(true);

      // Governance toggle disables skill from active list
      reg.setGovernance('lint', { enabled: false });
      expect(reg.list({ onlyEnabled: true }).some((s) => s.id === 'lint')).toBe(false);

      // Secret-literal guard blocks raw private key / token in DB upsert
      expect(() => reg.upsertSkill({
        name: 'bad-skill',
        body: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
      })).toThrow(/secret literals/i);

      // Bundles ledger
      const bunRec = reg.recordBundle({ name: 'starter-pack', sha256: 'abc123' });
      expect(reg.listBundles().map((b) => b.id)).toEqual([bunRec.id]);
    } finally {
      db.close();
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  });
});
