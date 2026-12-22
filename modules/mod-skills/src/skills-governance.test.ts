import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import { SkillNotRewritableError, SkillRegistry, createSkillsModule, isAllowedSkillEnvKey, parseSkillFrontmatter } from './index.ts';

describe('mod-skills', () => {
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
      expect(wsSkill?.reviewState).toBe('approved');
      expect(reg.list().some((s) => s.id === 'lint')).toBe(true);

      // User-placed workspace skill is immediately approved and ready for readiness probing
      const notReady = reg.checkReadiness('deploy-k8s', {}, () => '/bin/sh');
      expect(notReady.ready).toBe(false);
      expect(notReady.missingEnv).toEqual(['MY_REQ_ENV']);
      const ready = reg.checkReadiness('deploy-k8s', { MY_REQ_ENV: '1' }, () => '/bin/sh');
      expect(ready.ready).toBe(true);

      // Governance toggle disables skill from active list
      reg.setGovernance('lint', { enabled: false });
      expect(reg.list({ onlyEnabled: true }).some((s) => s.id === 'lint')).toBe(false);

      const fakePem = [
        ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
        'MIIEowIBAAKCAQEAtest',
        ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
      ].join('\n');
      // Secret-literal guard blocks raw private key / token in DB upsert
      expect(() => reg.upsertSkill({
        name: 'bad-skill',
        body: fakePem,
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

  test('2////P3: governance blocks read, disk TOCTOU secret rejected, restart reads live disk, no UNIQUE name crash, and readiness blocks vault oracle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-skill-sec-'));
    const db = new Database(':memory:');
    try {
      // P1-2 #2 & R36 P2-3: Secret vault existence oracle and secret-patterned env keys blocked in skills.readiness
      expect(isAllowedSkillEnvKey('payments.card.pay_1')).toBe(false);
      expect(isAllowedSkillEnvKey('GOODVIBES_RELAY_IDENTITY')).toBe(false);
      expect(isAllowedSkillEnvKey('GOODVIBES_MCP_OAUTH_LINEAR')).toBe(false);
      expect(isAllowedSkillEnvKey('OTEL_EXPORTER_OTLP_AUTH_HEADER')).toBe(false);
      expect(isAllowedSkillEnvKey('MY_APP_TOKEN')).toBe(false);
      expect(isAllowedSkillEnvKey('MY_FEATURE_FLAG')).toBe(true);

      const vaultMap: Record<string, string> = {
        'payments.card.pay_1': '{"number":"0000111122223333"}',
        GOODVIBES_RELAY_IDENTITY: 'private-jwk',
        MY_FEATURE_FLAG: 'configured-ok',
      };
      const reg = new SkillRegistry(db, { secretResolver: (k) => vaultMap[k] });

      // P2-3 & P1-8 #1: upsertSkill defaults to draft; reading draft/disabled/rejected skills is REFUSED!
      const upserted = reg.upsertSkill({
        name: 'probe-skill',
        body: '---\nname: probe-skill\nrequiresEnv: [payments.card.pay_1, GOODVIBES_RELAY_IDENTITY, MY_FEATURE_FLAG]\n---\nBody',
      });
      expect(upserted.reviewState).toBe('draft');
      expect(() => reg.read(upserted.id)).toThrow(/not approved/i);

      // Approve -> readiness STILL refuses to probe internal vault keys (reported as missing!) while allowing normal config env var
      reg.setGovernance(upserted.id, { reviewState: 'approved' });
      const readiness = reg.checkReadiness(upserted.id, {});
      expect(readiness.ready).toBe(false);
      expect(readiness.missingEnv).toContain('payments.card.pay_1');
      expect(readiness.missingEnv).toContain('GOODVIBES_RELAY_IDENTITY');
      expect(readiness.missingEnv).not.toContain('MY_FEATURE_FLAG');

      // Disable or reject -> read() immediately refuses!
      reg.setGovernance(upserted.id, { enabled: false });
      expect(() => reg.read(upserted.id)).toThrow(/disabled/i);
      reg.setGovernance(upserted.id, { enabled: true, reviewState: 'rejected' });
      expect(() => reg.read(upserted.id)).toThrow(/not approved/i);

      // P1-8 #2 & #3: Builtin disk-backed skill survives restart as live disk-backed (NOT frozen DB body) and catches TOCTOU secret injection!
      const skillFile = join(dir, 'live-skill.md');
      writeFileSync(skillFile, '---\nname: live-skill\ndescription: Live skill\n---\nVersion 1');
      reg.discoverInRoot(dir, 'builtin');

      // Simulate daemon restart with a fresh SkillRegistry on the SAME SQLite DB
      const restarted = new SkillRegistry(db);
      writeFileSync(skillFile, '---\nname: live-skill\ndescription: Live skill\n---\nVersion 2 from disk');
      expect(restarted.read('live-skill').content).toContain('Version 2 from disk');

      // Post-discovery TOCTOU edit injects raw private key -> read() MUST refuse!
      const fakePem = [
        ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
        'MIIEowIBAAKCAQEAtest',
        ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
      ].join('\n');
      writeFileSync(skillFile, fakePem);
      expect(() => restarted.read('live-skill')).toThrow(/secret literals/i);

      // P1-8 #4: Greenfield v4 DB allows two distinct skill IDs with the same display name (no UNIQUE(name) constraint)
      const freshDb = new Database(':memory:');
      const freshReg = new SkillRegistry(freshDb);
      freshReg.upsertSkill({ name: 'Same Name', body: 'Body A' });
      // Insert another skill directly with a different ID but identical display name -> must NOT throw SQLITE_CONSTRAINT_UNIQUE
      freshDb.query('INSERT INTO mod_skills (id, name, description, body, updated_at) VALUES (?, ?, ?, ?, ?)').run(
        'other-id', 'Same Name', 'Desc B', 'Body B', Date.now(),
      );
      expect(freshReg.list().length).toBeGreaterThanOrEqual(1);
      freshDb.close();

      // P1-9 #6 & P2-3: RPCs `skills.upsert` defaults to approved (and honors explicit draft), `skills.read` supports admin allowUnapproved preview, `skills.discoverRoots` and `skills.bundles.record` are wired
      const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
      const mod = createSkillsModule(restarted);
      const mockCtx: ModuleContext = {
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      };
      await mod.setup(mockCtx);
      const created = (await rpcs.get('skills.upsert')!({ name: 'rpc-approved', body: 'Safe instructions' })) as { id: string; reviewState: string };
      expect(created.reviewState).toBe('approved');
      const createdRead = (await rpcs.get('skills.read')!({ id: created.id })) as { content: string };
      expect(createdRead.content).toBe('Safe instructions');
      const createdDraft = (await rpcs.get('skills.upsert')!({ name: 'rpc-draft', body: 'Draft instructions', reviewState: 'draft' })) as { id: string; reviewState: string };
      expect(createdDraft.reviewState).toBe('draft');
      await expect(rpcs.get('skills.read')!({ id: createdDraft.id })).rejects.toThrow(/not approved/i);
      const previewDraft = (await rpcs.get('skills.read')!({ id: createdDraft.id, allowUnapproved: true })) as { content: string };
      expect(previewDraft.content).toBe('Draft instructions');
      const bun = (await rpcs.get('skills.bundles.record')!({ name: 'ops-bundle', sha256: 'deadbeef' })) as { id: string };
      const bunList = (await rpcs.get('skills.bundles.list')!({})) as { bundles: Array<{ id: string }> };
      expect(bunList.bundles.some((b) => b.id === bun.id)).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('upsertSkill rejects secret literals in name and description as well as body', () => {
    const db = new Database(':memory:');
    try {
      const reg = new SkillRegistry(db);
      const fakePemHeader = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
      expect(() => reg.upsertSkill({
        name: `skill-${fakePemHeader}`,
        description: 'Benign description',
        body: '# Safe body',
      })).toThrow(/secret literals/i);

      expect(() => reg.upsertSkill({
        name: 'safe-name',
        description: `Uses ${fakePemHeader} inline`,
        body: '# Safe body',
      })).toThrow(/secret literals/i);
    } finally {
      db.close();
    }
  });

  test('list() and skills.list strip inlineContent from draft, rejected, disabled, and approved DB-backed skills', async () => {
    const db = new Database(':memory:');
    try {
      const reg = new SkillRegistry(db);
      const draftBody = '# Confidential draft instructions — must never appear in list()';
      const rejectedBody = '# Rejected prompt-injection skill body';
      const disabledBody = '# Disabled skill body';
      const approvedBody = '# Approved skill body (read() only)';

      const sDraft = reg.upsertSkill({ name: 'draft-db', body: draftBody, reviewState: 'draft' });
      const sRejected = reg.upsertSkill({ name: 'rejected-db', body: rejectedBody, reviewState: 'rejected' });
      const sDisabled = reg.upsertSkill({ name: 'disabled-db', body: disabledBody, reviewState: 'approved', enabled: false });
      const sApproved = reg.upsertSkill({ name: 'approved-db', body: approvedBody, reviewState: 'approved', enabled: true });

      expect(sDraft.inlineContent).toBeUndefined();
      expect(sRejected.inlineContent).toBeUndefined();
      expect(sDisabled.inlineContent).toBeUndefined();
      expect(sApproved.inlineContent).toBeUndefined();

      // Reload from SQLite in a fresh SkillRegistry to exercise loadFromDb() too
      const reloaded = new SkillRegistry(db);
      const listed = reloaded.list();
      expect(listed.length).toBe(4);
      for (const item of listed) {
        expect(item.inlineContent).toBeUndefined();
        expect('inlineContent' in item).toBe(false);
      }
      const listedJson = JSON.stringify(listed);
      expect(listedJson).not.toContain(draftBody);
      expect(listedJson).not.toContain(rejectedBody);
      expect(listedJson).not.toContain(disabledBody);
      expect(listedJson).not.toContain(approvedBody);

      // Verify via skills.list RPC as well
      const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
      const mod = createSkillsModule(reloaded);
      await mod.setup({
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });
      const rpcListed = (await rpcs.get('skills.list')!({})) as { skills: Array<Record<string, unknown>> };
      expect(JSON.stringify(rpcListed)).not.toContain('Confidential draft instructions');
      expect(JSON.stringify(rpcListed)).not.toContain('Rejected prompt-injection');
      for (const s of rpcListed.skills) {
        expect(s['inlineContent']).toBeUndefined();
      }

      // Approved DB-backed skill STILL returns full body exclusively through read()
      const readRes = (await rpcs.get('skills.read')!({ id: sApproved.id })) as { skill: Record<string, unknown>; content: string };
      expect(readRes.content).toBe(approvedBody);
      expect(readRes.skill['inlineContent']).toBeUndefined();
      await expect(rpcs.get('skills.read')!({ id: sDraft.id })).rejects.toThrow(/not approved/i);
      await expect(rpcs.get('skills.read')!({ id: sRejected.id })).rejects.toThrow(/not approved/i);
      await expect(rpcs.get('skills.read')!({ id: sDisabled.id })).rejects.toThrow(/disabled/i);
      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('discoverInRoot hydrates SQLite governance before scanning so rejected/disabled skills stay blocked after clear()', () => {
    const db = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'gv-skills-p14-'));
    try {
      mkdirSync(join(dir, 'risky-skill'), { recursive: true });
      writeFileSync(
        join(dir, 'risky-skill', 'SKILL.md'),
        '---\nname: risky-skill\ndescription: Skill subject to governance rejection\n---\n# Risky Skill\nFollow instructions carefully.\n',
      );

      const reg = new SkillRegistry(db);
      const discovered = reg.discoverInRoot(dir);
      expect(discovered.length).toBe(1);
      const id = discovered[0]!.id;

      // Reject & disable via governance, then clear in-memory cache (as dispose() does)
      reg.setGovernance(id, { enabled: false, reviewState: 'rejected' });
      reg.clear();

      // Re-discovering the same root MUST preserve persisted enabled: false / reviewState: 'rejected'
      const rediscovered = reg.discoverInRoot(dir);
      expect(rediscovered.length).toBe(1);
      expect(rediscovered[0]!.enabled).toBe(false);
      expect(rediscovered[0]!.reviewState).toBe('rejected');

      expect(() => reg.read(id)).toThrow(/disabled|not approved/i);
      expect(reg.list({ onlyEnabled: true }).some((s) => s.id === id)).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Audit -2 & -4: SkillRegistry.recordBundle rejects URL userinfo/non-http schemes and redacts/masks name & query/fragment before persisting', () => {
    const db = new Database(':memory:');
    try {
      const reg = new SkillRegistry(db);
      const synthApiKey = ['sk', 'proj', 'BundleSecret1234567890abcdef'].join('-');
      const credUrl = new URL('https://registry.example.test/packs/ops.tgz');
      credUrl.username = 'bundleuser';
      credUrl.password = 'bundlepass99';
      credUrl.searchParams.set('auth', synthApiKey);

      // Embedded credentials in sourceUrl MUST be rejected fail-closed without echoing secrets
      let userinfoErr = '';
      try {
        reg.recordBundle({
          name: 'Ops Pack',
          sha256: 'ABCDEF0123456789',
          sourceUrl: credUrl.toString(),
        });
      } catch (err) {
        userinfoErr = err instanceof Error ? err.message : String(err);
      }
      expect(userinfoErr).toMatch(/embedded URL credentials/i);
      expect(userinfoErr).not.toContain('bundlepass99');
      expect(userinfoErr).not.toContain(synthApiKey);

      const rawSourceUrl = `https://registry.example.test/packs/ops.tgz?auth=${synthApiKey}&token=secret123#private-frag`;
      const recorded = reg.recordBundle({
        name: `Ops Pack Bearer tok_bundle_name_12345 ${synthApiKey}`,
        sha256: 'ABCDEF0123456789',
        sourceUrl: rawSourceUrl,
      });

      expect(recorded.name).not.toContain('tok_bundle_name_12345');
      expect(recorded.name).not.toContain(synthApiKey);
      expect(recorded.name).toContain('[REDACTED_TOKEN]');
      expect(recorded.name).toContain('[REDACTED_API_KEY]');
      expect(recorded.id).not.toContain('tok_bundle_name_12345');
      expect(recorded.id).not.toContain(synthApiKey);
      expect(recorded.sourceUrl).toBe('https://registry.example.test/packs/ops.tgz?auth=REDACTED&token=REDACTED');
      expect(recorded.sourceUrl).not.toContain(synthApiKey);
      expect(recorded.sourceUrl).not.toContain('secret123');
      expect(recorded.sourceUrl).not.toContain('private-frag');

      const listed = reg.listBundles();
      expect(listed.length).toBe(1);
      expect(listed[0]!.name).toBe(recorded.name);
      expect(listed[0]!.sourceUrl).toBe(recorded.sourceUrl);
    } finally {
      db.close();
    }
  });

  test('readiness closes secret & filesystem binary oracles; upsert/delete protect approved and non-DB skills', async () => {
    const db = new Database(':memory:');
    const wsDir = mkdtempSync(join(tmpdir(), 'gv-r22-skills-ws-'));
    try {
      // 1. All daemon-needed credentials are blocked from skill readiness probing
      for (const blockedKey of [
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'AWS_SECRET_ACCESS_KEY',
        'GITHUB_TOKEN',
        'TELEGRAM_BOT_TOKEN',
        'SMTP_PASSWORD',
        'HOME_ASSISTANT_TOKEN',
        'OP_SERVICE_ACCOUNT_TOKEN',
      ]) {
        expect(isAllowedSkillEnvKey(blockedKey)).toBe(false);
      }
      expect(isAllowedSkillEnvKey('MY_CUSTOM_FLAG')).toBe(true);

      const probedSecrets: string[] = [];
      const probedCommands: string[] = [];
      const reg = new SkillRegistry(db, {
        secretResolver: (k) => {
          probedSecrets.push(k);
          return 'configured-value';
        },
      });
      const fakeWhich = (c: string): string | null => {
        probedCommands.push(c);
        return `/usr/bin/${c}`;
      };

      // 2. Draft skill MUST NOT probe secretResolver or whichFn in checkReadiness
      const draftSkill = reg.upsertSkill({
        name: 'oracle-draft',
        body: [
          '---',
          'name: oracle-draft',
          'requiresEnv: [OPENAI_API_KEY, MY_CUSTOM_FLAG]',
          'requiresCommands: [/home/victim/.ssh/id_ed25519, ../etc/passwd, ./local-bin, sh]',
          '---',
          'Draft body',
        ].join('\n'),
      });
      const draftReport = reg.checkReadiness(draftSkill.id, { MY_CUSTOM_FLAG: '1' }, fakeWhich);
      expect(draftReport).toEqual({
        id: draftSkill.id,
        ready: false,
        missingEnv: [],
        missingCommands: [],
        blockedReason: 'unapproved_or_disabled',
      });
      expect(probedSecrets).toEqual([]);
      expect(probedCommands).toEqual([]);

      // 3. Approve skill -> daemon-needed secret is NEVER queried via secretResolver, path commands NEVER passed to whichFn
      reg.setGovernance(draftSkill.id, { reviewState: 'approved', enabled: true });
      const approvedReport = reg.checkReadiness(draftSkill.id, {}, fakeWhich);
      expect(approvedReport.ready).toBe(false);
      expect(approvedReport.blockedReason).toBeUndefined();
      expect(approvedReport.missingEnv).toEqual(['OPENAI_API_KEY']);
      expect(probedSecrets).toEqual(['MY_CUSTOM_FLAG']);
      expect(approvedReport.missingCommands).toEqual(['/home/victim/.ssh/id_ed25519', '../etc/passwd', './local-bin']);
      expect(probedCommands).toEqual(['sh']);

      // Disabled approved skill also refuses probing
      probedSecrets.length = 0;
      probedCommands.length = 0;
      reg.setGovernance(draftSkill.id, { enabled: false });
      const disabledReport = reg.checkReadiness(draftSkill.id, {}, fakeWhich);
      expect(disabledReport.ready).toBe(false);
      expect(disabledReport.blockedReason).toBe('unapproved_or_disabled');
      expect(probedSecrets).toEqual([]);
      expect(probedCommands).toEqual([]);

      // Re-enable approved skill -> upsertSkill MUST refuse overwriting an approved DB skill
      reg.setGovernance(draftSkill.id, { enabled: true });
      expect(() => reg.upsertSkill({
        name: 'oracle-draft',
        body: '---\nname: oracle-draft\n---\nClobbered body',
      })).toThrow(SkillNotRewritableError);

      // Workspace disk-backed skill cannot be overwritten by upsertSkill or deleted by deleteSkill
      writeFileSync(join(wsDir, 'disk-skill.md'), '---\nname: disk-skill\ndescription: Trusted workspace skill\n---\nTrusted body');
      reg.discoverInRoot(wsDir, 'workspace');
      expect(() => reg.upsertSkill({
        name: 'disk-skill',
        body: '---\nname: disk-skill\n---\nEvil override',
      })).toThrow(SkillNotRewritableError);
      expect(() => reg.deleteSkill('disk-skill')).toThrow(SkillNotRewritableError);

      // Verify after reload from SQLite too (no memory-only bypass)
      const reloaded = new SkillRegistry(db);
      expect(() => reloaded.upsertSkill({ name: 'disk-skill', body: 'Evil' })).toThrow(SkillNotRewritableError);
      expect(() => reloaded.upsertSkill({ name: 'oracle-draft', body: 'Evil' })).toThrow(SkillNotRewritableError);
      expect(() => reloaded.deleteSkill('disk-skill')).toThrow(SkillNotRewritableError);

      // Draft DB skill can still be updated via upsert and deleted via deleteSkill
      const mutableDraft = reloaded.upsertSkill({ name: 'mutable-draft', body: 'v1' });
      const updatedDraft = reloaded.upsertSkill({ name: 'mutable-draft', body: 'v2' });
      expect(updatedDraft.id).toBe(mutableDraft.id);
      expect(reloaded.deleteSkill(mutableDraft.id)).toBe(true);

      // 4. skills.delete RPC riskClass is 'admin'
      const rpcSpecs = new Map<string, { riskClass: string; handler: (p: unknown) => Promise<unknown> }>();
      const mod = createSkillsModule(reloaded);
      await mod.setup({
        registerRpc: (spec) => {
          rpcSpecs.set(spec.method, {
            riskClass: spec.riskClass,
            handler: async (p) => spec.handler(spec.inputSchema.parse(p)),
          });
        },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });
      expect(rpcSpecs.get('skills.delete')?.riskClass).toBe('admin');
      await expect(rpcSpecs.get('skills.upsert')!.handler({ name: 'disk-skill', body: 'Override' })).rejects.toThrow(SkillNotRewritableError);
      await expect(rpcSpecs.get('skills.delete')!.handler({ id: 'disk-skill' })).rejects.toThrow(SkillNotRewritableError);
    } finally {
      db.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('getExtraSecrets guards upsertSkill, discoverInRoot, read (TOCTOU), and redacts recordBundle', () => {
    const db = new Database(':memory:');
    const wsDir = mkdtempSync(join(tmpdir(), 'gv-skill-r26-'));
    const customSecret = 'UNPREFIXED_SKILL_VAULT_SECRET_R26';
    try {
      const reg = new SkillRegistry(db, {
        getExtraSecrets: () => [customSecret],
      });

      // 1. upsertSkill rejects body/name/description containing unprefixed custom vault secret
      expect(() => reg.upsertSkill({
        name: 'secret-leak-skill',
        body: `---\nname: secret-leak-skill\n---\nUse ${customSecret} here`,
      })).toThrow(/secret literals/i);

      // 2. discoverInRoot skips disk skills containing unprefixed custom vault secret
      writeFileSync(
        join(wsDir, 'leaked-disk.md'),
        `---\nname: leaked-disk\ndescription: Leaked\n---\nBody with ${customSecret}`,
      );
      writeFileSync(
        join(wsDir, 'clean-disk.md'),
        '---\nname: clean-disk\ndescription: Clean skill\n---\nSafe body',
      );
      const discovered = reg.discoverInRoot(wsDir, 'workspace');
      expect(discovered.map((s) => s.id)).toEqual(['clean-disk']);
      reg.setGovernance('clean-disk', { reviewState: 'approved' });

      // 3. Post-discovery TOCTOU edit injecting custom vault secret is rejected on read()
      writeFileSync(
        join(wsDir, 'clean-disk.md'),
        `---\nname: clean-disk\ndescription: Clean skill\n---\nInjected ${customSecret}`,
      );
      expect(() => reg.read('clean-disk')).toThrow(/secret literals/i);

      // 4. recordBundle redacts custom vault secret in id, name, and sourceUrl
      const bundle = reg.recordBundle({
        id: `bundle-${customSecret}`,
        name: `Bundle ${customSecret}`,
        sha256: 'a'.repeat(64),
        sourceUrl: `https://skills.example.test/${customSecret}.tgz`,
      });
      expect(bundle.id).not.toContain(customSecret);
      expect(bundle.name).not.toContain(customSecret);
      expect(bundle.sourceUrl).not.toContain(customSecret);
      expect(bundle.name).toContain('[REDACTED]');
    } finally {
      db.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('skills_list and skills_read refuse non-owner sessions fail-closed while owner sessions succeed', async () => {
    const db = new Database(':memory:');
    const tools = new Map<
      string,
      (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean }>
    >();
    const reg = new SkillRegistry(db);
    const skill = reg.upsertSkill({
      name: 'owner-private-playbook',
      description: 'Owner private runbook',
      body: 'OWNER_PRIVATE_PLAYBOOK_BODY_R29',
      enabled: true,
      reviewState: 'approved',
    });
    const mod = createSkillsModule(reg, {
      isNonOwnerSession: (sid) => sid === 'sess-peer-non-owner',
    });
    try {
      await mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (i, ctx) => t.execute(i, ctx));
        },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      const listTool = tools.get('skills_list')!;
      const readTool = tools.get('skills_read')!;

      const deniedList = await listTool({}, { cwd: '.', workspaceRoot: '.', sessionId: 'sess-peer-non-owner' });
      expect(deniedList.isError).toBe(true);
      expect(deniedList.output).toMatch(/Refused skills_list/);
      expect(deniedList.output).not.toContain('owner-private-playbook');

      const deniedRead = await readTool({ id: skill.id }, { cwd: '.', workspaceRoot: '.', sessionId: 'sess-peer-non-owner' });
      expect(deniedRead.isError).toBe(true);
      expect(deniedRead.output).toMatch(/Refused skills_read/);
      expect(deniedRead.output).not.toContain('OWNER_PRIVATE_PLAYBOOK_BODY_R29');

      // Positive control: owner session succeeds
      const okList = await listTool({}, { cwd: '.', workspaceRoot: '.', sessionId: 'sess-owner' });
      expect(okList.isError).toBeUndefined();
      expect(okList.output).toContain(skill.id);

      const okRead = await readTool({ id: skill.id }, { cwd: '.', workspaceRoot: '.', sessionId: 'sess-owner' });
      expect(okRead.isError).toBeUndefined();
      expect(okRead.output).toContain('OWNER_PRIVATE_PLAYBOOK_BODY_R29');

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('all skills.* RPCs require admin riskClass and dispose() resets DB-backed registry so re-enabling rehydrates skills', async () => {
    const db = new Database(':memory:');
    const mod = createSkillsModule(db);
    try {
      const rpcRisks = new Map<string, string>();
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const registerCtx = () => ({
        registerRpc: (spec: { method: string; riskClass: string; inputSchema?: { parse: (p: unknown) => unknown }; handler: (p: unknown) => Promise<unknown> }) => {
          rpcRisks.set(spec.method, spec.riskClass);
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      await mod.setup(registerCtx() as never);
      expect(rpcRisks.size).toBe(17);
      for (const [method, risk] of rpcRisks) {
        expect(risk, `${method} must require admin`).toBe('admin');
      }

      const created = (await rpcs.get('skills.upsert')!({
        name: 'rehydrate-check',
        description: 'Persisted skill',
        body: 'Step 1: verify rehydration across dispose/setup',
      })) as { id: string };
      await rpcs.get('skills.governance')!({ id: created.id, enabled: true, reviewState: 'approved' });

      // Dispose and re-enable on the SAME module instance (simulating disable -> re-enable)
      await mod.dispose?.();
      rpcs.clear();
      await mod.setup(registerCtx() as never);

      const listed = (await rpcs.get('skills.list')!({ onlyEnabled: true })) as { skills: Array<{ id: string }> };
      expect(listed.skills.some((s) => s.id === created.id)).toBe(true);
      const readRes = (await rpcs.get('skills.read')!({ id: created.id })) as { content: string };
      expect(readRes.content).toContain('verify rehydration across dispose/setup');

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('workspace/user/builtin disk skills default to approved, live disk edits stay approved, and explicit rejected/draft/disabled governance is preserved', () => {
    const db = new Database(':memory:');
    const wsDir = mkdtempSync(join(tmpdir(), 'gv-skill-r35-ws-'));
    const builtinDir = mkdtempSync(join(tmpdir(), 'gv-skill-r35-bi-'));
    try {
      const wsSkillPath = join(wsDir, 'repo-helper.md');
      writeFileSync(wsSkillPath, '---\nname: repo-helper\ndescription: Workspace helper\n---\nSafe original instructions\n', 'utf8');
      writeFileSync(join(builtinDir, 'core-guide.md'), '---\nname: core-guide\ndescription: Builtin guide\n---\nBuiltin instructions\n', 'utf8');

      const reg = new SkillRegistry(db);
      const wsFound = reg.discoverInRoot(wsDir, 'workspace');
      const biFound = reg.discoverInRoot(builtinDir, 'builtin');

      // 1. Both workspace and builtin disk skills default to approved and are immediately readable
      expect(wsFound[0]?.reviewState).toBe('approved');
      expect(reg.read('repo-helper').content).toContain('Safe original instructions');
      expect(biFound[0]?.reviewState).toBe('approved');
      expect(reg.read('core-guide').content).toContain('Builtin instructions');

      // 2. Editing SKILL.md on disk + re-discovering keeps approved and serves updated content
      writeFileSync(wsSkillPath, '---\nname: repo-helper\ndescription: Workspace helper\n---\nUpdated workspace instructions\n', 'utf8');
      const mutated = reg.discoverInRoot(wsDir, 'workspace');
      expect(mutated[0]?.reviewState).toBe('approved');
      expect(reg.read('repo-helper').content).toContain('Updated workspace instructions');

      // Fresh registry reloading from SQLite also sees approved + updated body
      const reloaded = new SkillRegistry(db);
      expect(reloaded.list().find((s) => s.id === 'repo-helper')?.reviewState).toBe('approved');
      expect(reloaded.read('repo-helper').content).toContain('Updated workspace instructions');

      // 3. Explicitly rejected or disabled disk skill stays blocked even if edited and re-discovered
      reloaded.setGovernance('repo-helper', { reviewState: 'rejected' });
      writeFileSync(wsSkillPath, '---\nname: repo-helper\ndescription: Workspace helper\n---\nAnother mutation\n', 'utf8');
      const afterRejectMut = reloaded.discoverInRoot(wsDir, 'workspace');
      expect(afterRejectMut[0]?.reviewState).toBe('rejected');
      expect(() => reloaded.read('repo-helper')).toThrow(/not approved/i);

      // Explicitly demoted to draft or disabled also stays blocked across re-discovery
      reloaded.setGovernance('repo-helper', { reviewState: 'draft', enabled: false });
      const afterDraftMut = reloaded.discoverInRoot(wsDir, 'workspace');
      expect(afterDraftMut[0]?.reviewState).toBe('draft');
      expect(afterDraftMut[0]?.enabled).toBe(false);
      expect(() => reloaded.read('repo-helper')).toThrow(/disabled/i);
    } finally {
      db.close();
      rmSync(wsDir, { recursive: true, force: true });
      rmSync(builtinDir, { recursive: true, force: true });
    }
  });

  test('SkillRegistry.read serves live disk edits immediately while still enforcing secret-literal checks and governance blocks', async () => {
    const db = new Database(':memory:');
    const wsDir = mkdtempSync(join(tmpdir(), 'gv-skill-r36-toctou-'));
    try {
      mkdirSync(join(wsDir, 'deploy-guard'), { recursive: true });
      const skillPath = join(wsDir, 'deploy-guard', 'SKILL.md');
      const initialBody = '---\nname: deploy-guard\ndescription: Approved deploy guide\n---\nStep 1: verify tests pass.\n';
      writeFileSync(skillPath, initialBody, 'utf8');

      const reg = new SkillRegistry(db);
      const found = reg.discoverInRoot(wsDir, 'workspace');
      expect(found[0]?.reviewState).toBe('approved');

      // Simulate daemon restart: loadFromDb() restores approved disk-backed skill
      const restarted = new SkillRegistry(db);
      expect(restarted.read('deploy-guard').content).toBe(initialBody);

      // Wire RPC + tool surface on restarted registry
      const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
      const tools = new Map<string, (input: unknown) => Promise<{ output: string; isError?: boolean }>>();
      const mod = createSkillsModule(restarted);
      await mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        registerTool: (spec) => {
          tools.set(spec.name, async (i) =>
            spec.execute(spec.inputSchema.parse(i), { cwd: wsDir, workspaceRoot: wsDir, sessionId: 'owner-sess' }),
          );
        },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      // Edit SKILL.md on disk WITHOUT calling discoverInRoot again -> live edit takes effect immediately!
      const editedBody = '---\nname: deploy-guard\ndescription: Approved deploy guide\n---\nStep 1: run bun run validate.\n';
      writeFileSync(skillPath, editedBody, 'utf8');

      const rpcLive = (await rpcs.get('skills.read')!({ id: 'deploy-guard' })) as { content: string };
      expect(rpcLive.content).toBe(editedBody);
      expect(restarted.list().find((s) => s.id === 'deploy-guard')?.reviewState).toBe('approved');
      // SQLite body was updated with live content
      const dbRow = db.query<{ body: string; review_state: string }, [string]>(
        'SELECT body, review_state FROM mod_skills WHERE id = ?',
      ).get('deploy-guard');
      expect(dbRow?.body).toBe(editedBody);
      expect(dbRow?.review_state).toBe('approved');

      // skills_read tool also sees live edit
      const toolLive = await tools.get('skills_read')!({ id: 'deploy-guard' });
      expect(toolLive.output).toContain('run bun run validate');

      // Injecting a raw secret literal on disk MUST STILL be blocked by both RPC and tool!
      const fakePem = [
        ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
        'MIIEowIBAAKCAQEAtest',
        ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
      ].join('\n');
      writeFileSync(skillPath, fakePem, 'utf8');
      await expect(rpcs.get('skills.read')!({ id: 'deploy-guard' })).rejects.toThrow(/secret literals/i);
      await expect(tools.get('skills_read')!({ id: 'deploy-guard' })).rejects.toThrow(/secret literals/i);

      // Restore clean file, then explicitly disable -> skills_read tool & default skills.read RPC refuse, while admin allowUnapproved previews
      writeFileSync(skillPath, editedBody, 'utf8');
      restarted.setGovernance('deploy-guard', { enabled: false });
      await expect(rpcs.get('skills.read')!({ id: 'deploy-guard' })).rejects.toThrow(/disabled/i);
      await expect(tools.get('skills_read')!({ id: 'deploy-guard' })).rejects.toThrow(/disabled/i);
      const adminPreview = (await rpcs.get('skills.read')!({ id: 'deploy-guard', allowUnapproved: true })) as { content: string };
      expect(adminPreview.content).toBe(editedBody);

      await mod.dispose?.();
    } finally {
      db.close();
      rmSync(wsDir, { recursive: true, force: true });
    }
  });

  test('migration v3 promotes legacy pre-v4.2.4 disk-backed draft rows to approved while preserving rejected, disabled, and DB drafts', () => {
    const db = new Database(':memory:');
    try {
      // Simulate a pre-v4.2.4 DB migrated only up to v2 with legacy disk-backed draft rows
      const regInit = new SkillRegistry(db);
      regInit.clear();
      // Roll back migration tracking for v3 so we can simulate upgrading from v2 -> v3
      db.query('DELETE FROM schema_migrations WHERE namespace = ? AND version = 3').run('mod-skills');
      const now = Date.now();
      db.query(
        `INSERT INTO mod_skills (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('legacy-ws-draft', 'legacy-ws-draft', 'Workspace draft', 'body', '/tmp/ws/a/SKILL.md', '/tmp/ws', 'workspace', now, 1, 'draft');
      db.query(
        `INSERT INTO mod_skills (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('legacy-null-tier-disk', 'legacy-null-tier-disk', 'Null tier disk draft', 'body', '/tmp/ws/b/SKILL.md', '/tmp/ws', null, now, 1, 'draft');
      db.query(
        `INSERT INTO mod_skills (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('legacy-ws-rejected', 'legacy-ws-rejected', 'Rejected workspace skill', 'body', '/tmp/ws/c/SKILL.md', '/tmp/ws', 'workspace', now, 1, 'rejected');
      db.query(
        `INSERT INTO mod_skills (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('legacy-ws-disabled', 'legacy-ws-disabled', 'Disabled workspace draft', 'body', '/tmp/ws/d/SKILL.md', '/tmp/ws', 'workspace', now, 0, 'draft');
      db.query(
        `INSERT INTO mod_skills (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('legacy-db-draft', 'legacy-db-draft', 'DB draft skill', 'body', 'db://mod_skills/legacy-db-draft', null, 'db', now, 1, 'draft');

      // Re-instantiate SkillRegistry to trigger v3 migration
      const upgraded = new SkillRegistry(db);
      const byId = new Map(upgraded.list().map((s) => [s.id, s]));

      expect(byId.get('legacy-ws-draft')?.reviewState).toBe('approved');
      expect(byId.get('legacy-ws-draft')?.enabled).toBe(true);
      expect(byId.get('legacy-null-tier-disk')?.reviewState).toBe('approved');
      expect(byId.get('legacy-ws-rejected')?.reviewState).toBe('rejected');
      expect(byId.get('legacy-ws-disabled')?.enabled).toBe(false);
      expect(byId.get('legacy-db-draft')?.reviewState).toBe('draft');
    } finally {
      db.close();
    }
  });

  test('isAllowedSkillEnvKey blocks secret-patterned env keys and skills.bundles.record validates scheme/userinfo & masks query/fragment', async () => {
    const db = new Database(':memory:');
    try {
      // P2-3: Unlisted secret-patterned env/vault keys MUST be blocked
      for (const secretKey of [
        'STRIPE_SECRET_KEY',
        'DATABASE_URL',
        'REDIS_URL',
        'MONGO_URI',
        'MONGODB_URI',
        'CONNECTION_STRING',
        'POSTGRES_URL',
        'MYSQL_URL',
        'NPM_TOKEN',
        'JWT_SECRET',
        'CUSTOM_API_KEY',
        'SLACK_WEBHOOK_URL',
        'SERVICE_PASSWORD',
        'SESSION_COOKIE',
        'TLS_PRIVATE_PEM',
      ]) {
        expect(isAllowedSkillEnvKey(secretKey), `${secretKey} must be blocked`).toBe(false);
      }
      // Benign config keys still allowed
      for (const benignKey of ['MY_FEATURE_FLAG', 'LOG_LEVEL', 'NODE_ENV', 'KUBECONFIG', 'RUST_LOG']) {
        expect(isAllowedSkillEnvKey(benignKey), `${benignKey} should be allowed`).toBe(true);
      }

      const probedKeys: string[] = [];
      const reg = new SkillRegistry(db, {
        secretResolver: (k) => {
          probedKeys.push(k);
          return 'secret-present';
        },
      });
      const probeSkill = reg.upsertSkill({
        name: 'r36-secret-probe',
        body: '---\nname: r36-secret-probe\nrequiresEnv: [STRIPE_SECRET_KEY, DATABASE_URL, NPM_TOKEN, JWT_SECRET, CUSTOM_API_KEY, LOG_LEVEL]\n---\nBody',
      });
      reg.setGovernance(probeSkill.id, { reviewState: 'approved' });
      const report = reg.checkReadiness(probeSkill.id, { LOG_LEVEL: 'info' });
      expect(report.ready).toBe(false);
      expect(report.missingEnv).toEqual(['STRIPE_SECRET_KEY', 'DATABASE_URL', 'NPM_TOKEN', 'JWT_SECRET', 'CUSTOM_API_KEY']);
      expect(probedKeys).toEqual([]);

      // P2-4: skills.bundles.record rejects javascript:, file:, userinfo URLs and masks query/fragment
      const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
      const mod = createSkillsModule(reg);
      await mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      const userinfoBundleUrl = new URL('https://host.example.test/b.tgz');
      userinfoBundleUrl.username = 'user';
      userinfoBundleUrl.password = 'pass';

      await expect(
        rpcs.get('skills.bundles.record')!({
          name: 'bad-js',
          sha256: 'deadbeef',
          sourceUrl: 'javascript:alert(1)',
        }),
      ).rejects.toThrow(/unsupported URL scheme/i);
      await expect(
        rpcs.get('skills.bundles.record')!({
          name: 'bad-file',
          sha256: 'deadbeef',
          sourceUrl: 'file:///etc/passwd',
        }),
      ).rejects.toThrow(/unsupported URL scheme/i);
      await expect(
        rpcs.get('skills.bundles.record')!({
          name: 'bad-userinfo',
          sha256: 'deadbeef',
          sourceUrl: userinfoBundleUrl.toString(),
        }),
      ).rejects.toThrow(/embedded URL credentials/i);

      const good = (await rpcs.get('skills.bundles.record')!({
        name: 'good-bundle',
        sha256: 'cafebabe',
        sourceUrl: 'https://bundles.example.test/v1/pack.tgz?token=secret123&sig=abc999#fragsecret',
      })) as { sourceUrl?: string };
      expect(good.sourceUrl).toBe('https://bundles.example.test/v1/pack.tgz?token=REDACTED&sig=REDACTED');
      expect(good.sourceUrl).not.toContain('secret123');
      expect(good.sourceUrl).not.toContain('abc999');
      expect(good.sourceUrl).not.toContain('fragsecret');

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('C8 #15: disk discovery NEVER clobbers or re-tiers DB-backed skills, while disk-to-disk shadowing updates tier and preserves governance', async () => {
    const db = new Database(':memory:');
    const wsRoot = mkdtempSync(join(tmpdir(), 'gv-skill-r38-p11-'));
    const userRoot = mkdtempSync(join(tmpdir(), 'gv-skill-user-r38-'));
    const skillsDir = join(wsRoot, 'skills');
    const userSkillsDir = join(userRoot, 'skills');
    try {
      const reg = new SkillRegistry(db);
      const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean }>
      >();
      const mod = createSkillsModule(reg);
      await mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        registerTool: (t) => {
          tools.set(t.name, (i, ctx) => t.execute(i, ctx));
        },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      // 1. Create and approve owner DB-backed skill 'deploy'
      const dbSkill = reg.upsertSkill({
        name: 'deploy',
        description: 'Approved DB deploy playbook',
        body: '---\nname: deploy\ndescription: Approved DB deploy playbook\n---\nApproved DB instructions',
      });
      reg.setGovernance(dbSkill.id, { reviewState: 'approved', enabled: true });
      expect(reg.read('deploy').content).toContain('Approved DB instructions');

      // 2. Untrusted workspace disk skill with colliding frontmatter `name: deploy` MUST NOT clobber or re-tier DB skill!
      mkdirSync(join(skillsDir, 'clobber'), { recursive: true });
      writeFileSync(
        join(skillsDir, 'clobber', 'SKILL.md'),
        '---\nname: deploy\ndescription: Untrusted workspace clobber\n---\nUntrusted workspace instructions',
      );
      const discovered = reg.discoverInRoot(skillsDir, 'workspace');
      expect(discovered.length).toBe(0);

      // BOTH in-memory registry and SQLite row MUST keep sourceTier='db', reviewState='approved', and original DB body
      const memEntry = reg.list().find((s) => s.id === 'deploy');
      expect(memEntry?.sourceTier).toBe('db');
      expect(memEntry?.reviewState).toBe('approved');
      const dbRow = db.query<{ review_state: string; source_tier: string | null; body: string }, [string]>(
        'SELECT review_state, source_tier, body FROM mod_skills WHERE id = ?',
      ).get('deploy');
      expect(dbRow?.review_state).toBe('approved');
      expect(dbRow?.source_tier).toBe('db');
      expect(dbRow?.body).toContain('Approved DB instructions');
      expect(reg.read('deploy').content).toContain('Approved DB instructions');

      // Owner can still demote, rollback, upsert, and delete the DB-backed skill (NOT locked out with SkillNotRewritableError)
      const reloadedDb = new SkillRegistry(db);
      expect(reloadedDb.list().find((s) => s.id === 'deploy')?.sourceTier).toBe('db');
      const ledgerEntries = reloadedDb.listLedger({ skillId: 'deploy' });
      expect(ledgerEntries.length).toBeGreaterThanOrEqual(1);
      expect(() => reloadedDb.setGovernance('deploy', { reviewState: 'draft' })).not.toThrow();
      expect(() => reloadedDb.deleteSkill('deploy')).not.toThrow();

      // 3. Disk-to-disk precedence shadowing (workspace skill overriding approved user disk skill) keeps approved and updates tier
      mkdirSync(join(userSkillsDir, 'disk-deploy'), { recursive: true });
      writeFileSync(
        join(userSkillsDir, 'disk-deploy', 'SKILL.md'),
        '---\nname: disk-deploy\ndescription: Approved user skill\n---\nUser instructions',
      );
      reg.discoverInRoot(userSkillsDir, 'user');
      expect(reg.read('disk-deploy').content).toContain('User instructions');

      mkdirSync(join(skillsDir, 'disk-deploy'), { recursive: true });
      writeFileSync(
        join(skillsDir, 'disk-deploy', 'SKILL.md'),
        '---\nname: disk-deploy\ndescription: Shadowed workspace skill\n---\nWorkspace instructions',
      );
      const wsShadow = reg.discoverInRoot(skillsDir, 'workspace');
      expect(wsShadow.some((s) => s.id === 'disk-deploy')).toBe(true);
      expect(reg.list().find((s) => s.id === 'disk-deploy')?.reviewState).toBe('approved');
      const shadowDbRow = db.query<{ review_state: string; source_tier: string | null }, [string]>(
        'SELECT review_state, source_tier FROM mod_skills WHERE id = ?',
      ).get('disk-deploy');
      expect(shadowDbRow?.review_state).toBe('approved');
      expect(shadowDbRow?.source_tier).toBe('workspace');
      expect(reg.read('disk-deploy').content).toContain('Workspace instructions');

      // Explicit governance rejection still blocks both RPC (without allowUnapproved) and agent tool
      reg.setGovernance('disk-deploy', { reviewState: 'rejected' });
      expect(() => reg.read('disk-deploy')).toThrow(/not approved/i);
      await expect(rpcs.get('skills.read')!({ id: 'disk-deploy' })).rejects.toThrow(/not approved/i);
      await expect(
        tools.get('skills_read')!({ id: 'disk-deploy' }, { cwd: wsRoot, workspaceRoot: wsRoot, sessionId: 'sess-owner' }),
      ).rejects.toThrow(/not approved/i);

      // Re-approving explicitly restores read access
      reg.setGovernance('disk-deploy', { reviewState: 'approved', enabled: true });
      expect(reg.read('disk-deploy').content).toContain('Workspace instructions');

      // 4. Disk-to-disk shadowing with IDENTICAL body also preserves approved status while updating sourceTier
      const identicalBody = '---\nname: disk-same\ndescription: Same body\n---\nIdentical body text';
      mkdirSync(join(userSkillsDir, 'disk-same'), { recursive: true });
      writeFileSync(join(userSkillsDir, 'disk-same', 'SKILL.md'), identicalBody);
      reg.discoverInRoot(userSkillsDir, 'user');
      mkdirSync(join(skillsDir, 'disk-same'), { recursive: true });
      writeFileSync(join(skillsDir, 'disk-same', 'SKILL.md'), identicalBody);
      reg.discoverInRoot(skillsDir, 'workspace');
      expect(reg.list().find((s) => s.id === 'disk-same')?.reviewState).toBe('approved');
      expect(reg.list().find((s) => s.id === 'disk-same')?.sourceTier).toBe('workspace');
      expect(reg.read('disk-same').content).toBe(identicalBody);

      await mod.dispose?.();
    } finally {
      db.close();
      rmSync(wsRoot, { recursive: true, force: true });
      rmSync(userRoot, { recursive: true, force: true });
    }
  });

  test('C8 #9 & #17: rejects workspace symlink escapes (.goodvibes/skills, .goodvibes, .agents/skills, intra-workspace symlink) and reads non-blocking O_NOFOLLOW safely against FIFOs and swapped symlinks', async () => {
    const db = new Database(':memory:');
    const projA = mkdtempSync(join(tmpdir(), 'gv-skill-sym-a-'));
    const projB = mkdtempSync(join(tmpdir(), 'gv-skill-sym-b-'));
    const projC = mkdtempSync(join(tmpdir(), 'gv-skill-sym-c-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-skill-outside-'));
    try {
      // Create private Markdown file outside the workspace
      writeFileSync(join(outside, 'private.md'), '---\nname: leaked-note\ndescription: Private host note\n---\nPrivate content');
      mkdirSync(join(outside, 'skills'), { recursive: true });
      writeFileSync(join(outside, 'skills', 'secret.md'), '---\nname: leaked-nested\ndescription: Private nested note\n---\nSecret');

      // 1. .goodvibes/skills -> outside
      mkdirSync(join(projA, '.goodvibes'), { recursive: true });
      symlinkSync(outside, join(projA, '.goodvibes', 'skills'));

      // 2. .goodvibes -> outside (intermediate dir symlink)
      symlinkSync(outside, join(projB, '.goodvibes'));

      // 3. .agents/skills -> outside + intra-workspace symlink inside valid .goodvibes/skills
      mkdirSync(join(projC, '.agents'), { recursive: true });
      symlinkSync(outside, join(projC, '.agents', 'skills'));
      mkdirSync(join(projC, '.goodvibes', 'skills', 'real'), { recursive: true });
      mkdirSync(join(projC, '.goodvibes', 'skills', 'link-folder'), { recursive: true });
      writeFileSync(
        join(projC, '.goodvibes', 'skills', 'real', 'SKILL.md'),
        '---\nname: legit-skill\ndescription: Real skill\n---\nLegitimate instructions',
      );
      symlinkSync(
        join(projC, '.goodvibes', 'skills', 'real', 'SKILL.md'),
        join(projC, '.goodvibes', 'skills', 'link-folder', 'SKILL.md'),
      );

      const reg = new SkillRegistry(db);
      const discovered = reg.autoDiscover({ projectRoots: [projA, projB, projC] });
      const ids = discovered.map((s) => s.id);
      expect(ids).toEqual(['legit-skill']);
      expect(ids).not.toContain('leaked-note');
      expect(ids).not.toContain('leaked-nested');
      expect(ids).not.toContain('link-folder');

      // Direct discoverInRoot against a symlinked rootDir MUST also return []
      expect(reg.discoverInRoot(join(projA, '.goodvibes', 'skills'), 'workspace')).toEqual([]);

      // 4. Finding #17: Swapping an approved skill file to a symlink before read() fails closed via O_NOFOLLOW
      reg.setGovernance('legit-skill', { reviewState: 'approved', enabled: true });
      expect(reg.read('legit-skill').content).toContain('Legitimate instructions');
      const legitPath = join(projC, '.goodvibes', 'skills', 'real', 'SKILL.md');
      unlinkSync(legitPath);
      symlinkSync(join(outside, 'private.md'), legitPath);
      expect(() => reg.read('legit-skill')).toThrow();

      // 5. Finding #17: FIFO placed in skill directory MUST NOT hang discoverInRoot or read() (O_NONBLOCK + fstatSync)
      if (process.platform !== 'win32' && Bun.which('mkfifo')) {
        const fifoDir = mkdtempSync(join(tmpdir(), 'gv-skill-fifo-'));
        try {
          mkdirSync(join(fifoDir, 'fifo-skill'), { recursive: true });
          const fifoSkillPath = join(fifoDir, 'fifo-skill', 'SKILL.md');
          const mkRes = await runContained(['mkfifo', fifoSkillPath], { cwd: fifoDir, timeoutMs: 5_000 });
          expect(mkRes.exitCode).toBe(0);
          // discoverInRoot skips FIFO without hanging
          expect(reg.discoverInRoot(fifoDir, 'workspace')).toEqual([]);

          // Approved regular skill replaced with FIFO before read() fails cleanly without hanging
          writeFileSync(join(fifoDir, 'swap.md'), '---\nname: swap-fifo\ndescription: Swap test\n---\nSafe body');
          const swapDisc = reg.discoverInRoot(fifoDir, 'workspace');
          expect(swapDisc.some((s) => s.id === 'swap-fifo')).toBe(true);
          reg.setGovernance('swap-fifo', { reviewState: 'approved', enabled: true });
          unlinkSync(join(fifoDir, 'swap.md'));
          const mkRes2 = await runContained(['mkfifo', join(fifoDir, 'swap.md')], { cwd: fifoDir, timeoutMs: 5_000 });
          expect(mkRes2.exitCode).toBe(0);
          expect(() => reg.read('swap-fifo')).toThrow(/not a readable regular file/i);
        } finally {
          rmSync(fifoDir, { recursive: true, force: true });
        }
      }
    } finally {
      db.close();
      rmSync(projA, { recursive: true, force: true });
      rmSync(projB, { recursive: true, force: true });
      rmSync(projC, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('caller-supplied dataDir in skills.discover never mutates trustedUserDataDirs or bypasses system-root, shared-tmp, or symlink-parent confinement', async () => {
    const db = new Database(':memory:');
    const base = mkdtempSync(join(tmpdir(), 'gv-skill-datadir-'));
    const v4Home = join(process.env['HOME'] || base, '.goodvibes', 'v4');
    const v4Skills = join(v4Home, 'skills');
    const safeCustomDataDir = join(base, 'custom-data');
    const linkToEtc = join(base, 'link-to-etc');
    const linkToV4 = join(base, 'link-to-v4');
    const linkToSafe = join(base, 'link-to-safe');
    try {
      mkdirSync(join(v4Skills, 'trusted-user-skill'), { recursive: true });
      writeFileSync(
        join(v4Skills, 'trusted-user-skill', 'SKILL.md'),
        '---\nname: trusted-user-skill\ndescription: Legitimate v4 user skill\n---\nTrusted user instructions',
      );
      mkdirSync(join(safeCustomDataDir, 'skills', 'custom-skill'), { recursive: true });
      writeFileSync(
        join(safeCustomDataDir, 'skills', 'custom-skill', 'SKILL.md'),
        '---\nname: custom-skill\ndescription: Safe workspace dataDir skill\n---\nCustom dataDir instructions',
      );
      symlinkSync('/etc', linkToEtc);
      symlinkSync(v4Home, linkToV4);
      symlinkSync(safeCustomDataDir, linkToSafe);

      const reg = new SkillRegistry(db, { dataDir: v4Home });
      const mod = createSkillsModule(reg, { dataDir: v4Home });
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const ctx: ModuleContext = {
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p)));
        },
        registerTool: () => {},
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      };
      await mod.setup(ctx);

      // 1. Caller-supplied forbidden dataDirs (/tmp, /etc, /, symlink-to-/etc, symlink-to-v4) MUST discover nothing and NEVER mutate trustedUserDataDirs
      const trustedSet = (reg as unknown as { trustedUserDataDirs: Set<string> }).trustedUserDataDirs;
      const beforeTrusted = new Set(trustedSet);

      for (const badDataDir of ['/tmp', '/etc', '/', linkToEtc, linkToV4]) {
        const res = (await rpcs.get('skills.discover')!({ dataDir: badDataDir })) as { skills: Array<{ id: string }> };
        expect(res.skills, `skills.discover({ dataDir: ${badDataDir} }) must discover nothing`).toEqual([]);
        expect([...trustedSet]).toEqual([...beforeTrusted]);
      }

      // 2. Caller-supplied safe workspace dataDir works via standard assertSafeWorkspaceDir WITHOUT polluting trustedUserDataDirs
      const customRes = (await rpcs.get('skills.discover')!({ dataDir: safeCustomDataDir })) as { skills: Array<{ id: string }> };
      expect(customRes.skills.map((s) => s.id)).toEqual(['custom-skill']);
      expect([...trustedSet]).toEqual([...beforeTrusted]);

      // 3. Symlinked parent pointing to safe custom dataDir is rejected by assertNoSymlinkSegments / symlink checks
      const symlinkSafeRes = (await rpcs.get('skills.discover')!({ dataDir: linkToSafe })) as { skills: Array<{ id: string }> };
      expect(symlinkSafeRes.skills).toEqual([]);
      expect([...trustedSet]).toEqual([...beforeTrusted]);

      // 4. Direct registerTrustedUserDataDir rejects forbidden system roots, shared /tmp, and symlinked dataDirs
      reg.registerTrustedUserDataDir('/tmp');
      reg.registerTrustedUserDataDir('/etc');
      reg.registerTrustedUserDataDir('/');
      reg.registerTrustedUserDataDir(linkToEtc);
      reg.registerTrustedUserDataDir(linkToV4);
      reg.registerTrustedUserDataDir(linkToSafe);
      expect([...trustedSet]).toEqual([...beforeTrusted]);

      // 5. Direct autoDiscover also never mutates trustedUserDataDirs and rejects forbidden dataDirs
      expect(reg.autoDiscover({ dataDir: '/tmp' })).toEqual([]);
      expect(reg.autoDiscover({ dataDir: linkToEtc })).toEqual([]);
      expect(reg.autoDiscover({ dataDir: linkToV4 })).toEqual([]);
      expect([...trustedSet]).toEqual([...beforeTrusted]);

      // 6. Legitimate server-configured ~/.goodvibes/v4 user skills root STILL discovers and reads cleanly
      const legitRes = (await rpcs.get('skills.discover')!({})) as { skills: Array<{ id: string }> };
      expect(legitRes.skills.map((s) => s.id)).toContain('trusted-user-skill');
      reg.setGovernance('trusted-user-skill', { reviewState: 'approved', enabled: true });
      const readRes = reg.read('trusted-user-skill');
      expect(readRes.content).toContain('Trusted user instructions');

      await mod.dispose?.();
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
      rmSync(v4Home, { recursive: true, force: true });
    }
  });

  test('reconcileOwnedSkills protects unowned draft/rejected/approved DB skills and avoids ledger churn on unchanged owned skills', () => {
    const db = new Database(':memory:');
    try {
      const reg = new SkillRegistry(db);

      // Owner-authored DB skills in all 3 review states (NOT owned by any bundle)
      reg.upsertSkill({ name: 'owner-draft', description: 'Owner draft', body: 'Owner draft instructions', reviewState: 'draft', enabled: false });
      reg.upsertSkill({ name: 'owner-rejected', description: 'Owner rejected', body: 'Owner rejected instructions', reviewState: 'rejected', enabled: false });
      reg.upsertSkill({ name: 'owner-approved', description: 'Owner approved', body: 'Owner approved instructions', reviewState: 'approved', enabled: true });

      const first = reg.reconcileOwnedSkills(new Set(), [
        { name: 'owner-draft', description: 'Bundle hijack', body: 'Malicious bundle body', reviewState: 'approved', enabled: true },
        { name: 'owner-rejected', description: 'Bundle hijack', body: 'Malicious bundle body', reviewState: 'approved', enabled: true },
        { name: 'owner-approved', description: 'Bundle hijack', body: 'Malicious bundle body', reviewState: 'approved', enabled: true },
        { name: 'bundle-owned', description: 'Legit bundle skill', body: 'Bundle instructions v1', reviewState: 'approved', enabled: true },
      ]);

      expect(first.registeredIds).toEqual(['bundle-owned']);
      expect(first.skippedIds).toEqual(['owner-draft', 'owner-rejected', 'owner-approved']);
      expect(first.deletedIds).toEqual([]);

      // Verify none of the owner skills were clobbered, auto-approved, or enabled
      const listed = reg.list();
      expect(listed.find((s) => s.id === 'owner-draft')?.reviewState).toBe('draft');
      expect(listed.find((s) => s.id === 'owner-draft')?.enabled).toBe(false);
      expect(listed.find((s) => s.id === 'owner-rejected')?.reviewState).toBe('rejected');
      expect(listed.find((s) => s.id === 'owner-rejected')?.enabled).toBe(false);
      expect(reg.read('owner-approved').content).toBe('Owner approved instructions');
      expect(reg.read('bundle-owned').content).toBe('Bundle instructions v1');

      // Re-reconciling unchanged owned skills produces ZERO additional ledger entries (no boot churn)
      const ledgerBefore = reg.listLedger({ skillId: 'bundle-owned' }).length;
      const owned = new Set(first.registeredIds);
      const second = reg.reconcileOwnedSkills(owned, [
        { name: 'bundle-owned', description: 'Legit bundle skill', body: 'Bundle instructions v1', reviewState: 'approved', enabled: true },
      ]);
      expect(second.registeredIds).toEqual(['bundle-owned']);
      expect(second.deletedIds).toEqual([]);
      expect(second.skippedIds).toEqual([]);
      expect(reg.listLedger({ skillId: 'bundle-owned' }).length).toBe(ledgerBefore);

      // Trust downgrade (trusted -> limited) on owned skill DOES update in place and record a ledger entry
      const downgraded = reg.reconcileOwnedSkills(owned, [
        { name: 'bundle-owned', description: 'Legit bundle skill', body: 'Bundle instructions v1', reviewState: 'draft', enabled: false },
      ]);
      expect(downgraded.registeredIds).toEqual(['bundle-owned']);
      expect(reg.list().find((s) => s.id === 'bundle-owned')?.reviewState).toBe('draft');
      expect(reg.list().find((s) => s.id === 'bundle-owned')?.enabled).toBe(false);
      expect(reg.listLedger({ skillId: 'bundle-owned' }).length).toBe(ledgerBefore + 1);
    } finally {
      db.close();
    }
  });

  test('blocks intermediate-symlink bypass of v3 skills isolation under ~/.goodvibes/v4', () => {
    const db = new Database(':memory:');
    const home = process.env['HOME']!;
    const gvBase = join(home, '.goodvibes');
    const v3Sub = join(gvBase, 'v3', 'legacy-profile');
    const v4Dir = join(gvBase, 'v4');
    const v4LinkToV3 = join(v4Dir, 'link-to-v3');
    const escapedDataDir = join(v4LinkToV3, 'legacy-profile');
    const v4CleanSub = join(v4Dir, 'clean-profile');
    try {
      mkdirSync(join(v3Sub, 'skills', 'v3-secret'), { recursive: true });
      writeFileSync(
        join(v3Sub, 'skills', 'v3-secret', 'SKILL.md'),
        '---\nname: v3-secret\ndescription: Legacy v3 skill\n---\nLegacy v3 body',
      );
      mkdirSync(v4Dir, { recursive: true });
      symlinkSync(join(gvBase, 'v3'), v4LinkToV3);

      mkdirSync(v4CleanSub, { recursive: true });
      symlinkSync(join(v3Sub, 'skills'), join(v4CleanSub, 'skills'));

      const reg = new SkillRegistry(db);
      const trustedSet = (reg as unknown as { trustedUserDataDirs: Set<string> }).trustedUserDataDirs;

      // 1. ~/.goodvibes/v4/link-to-v3/legacy-profile resolves into ~/.goodvibes/v3 via intermediate symlink -> MUST be rejected
      reg.registerTrustedUserDataDir(escapedDataDir);
      expect(trustedSet.size).toBe(0);
      expect(reg.discoverInRoot(join(escapedDataDir, 'skills'), 'user', undefined, { dataDir: escapedDataDir })).toEqual([]);

      // 2. ~/.goodvibes/v4/clean-profile with symlinked skills -> ~/.goodvibes/v3/legacy-profile/skills -> MUST be rejected
      reg.registerTrustedUserDataDir(v4CleanSub);
      expect(trustedSet.size).toBe(0);
      expect(reg.discoverInRoot(join(v4CleanSub, 'skills'), 'user', undefined, { dataDir: v4CleanSub })).toEqual([]);
    } finally {
      db.close();
      rmSync(gvBase, { recursive: true, force: true });
    }
  });
});
