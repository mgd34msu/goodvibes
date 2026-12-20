import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathMatchesSensitivePattern } from './command-expansion.ts';
import { PRODUCT_HOME_LITERAL_RE } from './product-reach-paths.ts';
import { validateAllowPathPrefix } from './remembered-rules.ts';
import {
  classifyCredentialScope,
  CREDENTIAL_SCOPE_DECLARATIONS,
  isAcpAgentAllowed,
  isBlockedInternalSecretRefKey,
  ManagedPolicySchema,
  PolicyGate,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Multi-repo PolicyGate workspace scoping', () => {
  test('approving a write or command in Repo A NEVER authorizes Repo B in a multi-repo session', async () => {
    const base = makeTempDir('gv-p6-pol-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    mkdirSync(join(repoA, 'src'), { recursive: true });
    mkdirSync(join(repoB, 'src'), { recursive: true });
    writeFileSync(join(repoA, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(repoB, 'src', 'b.ts'), 'export const b = 2;\n');

    const gate = new PolicyGate();

    // Remember workspace-scoped approvals strictly for Repo A
    gate.remember({
      scope: 'workspace',
      workspaceRoot: repoA,
      toolName: 'write_file',
      pathPrefix: 'src',
      action: 'allow',
    });
    gate.remember({
      scope: 'workspace',
      workspaceRoot: repoA,
      toolName: 'run_command',
      commandPrefix: 'git status',
      action: 'allow',
    });

    // 1. Write inside Repo A -> allowed via remembered Repo A rule
    const allowWriteA = await gate.evaluate({
      sessionId: 'sess_multi',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      toolName: 'write_file',
      riskClass: 'write',
      summary: 'edit a.ts',
      targetPaths: [join(repoA, 'src', 'a.ts')],
      mode: 'ask',
    });
    expect(allowWriteA.action).toBe('allow');
    expect(allowWriteA.decidedBy).toBe('memory');

    // 2. Write inside Repo B -> MUST ask (Repo A rule must NEVER bleed into Repo B!)
    const askWriteB = await gate.evaluate({
      sessionId: 'sess_multi',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      toolName: 'write_file',
      riskClass: 'write',
      summary: 'edit b.ts',
      targetPaths: [join(repoB, 'src', 'b.ts')],
      mode: 'ask',
    });
    expect(askWriteB.action).toBe('ask');

    // 3. Cross-repo write touching BOTH Repo A and Repo B -> MUST ask
    const askCrossRepo = await gate.evaluate({
      sessionId: 'sess_multi',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      toolName: 'write_file',
      riskClass: 'write',
      summary: 'edit both repos',
      targetPaths: [join(repoA, 'src', 'a.ts'), join(repoB, 'src', 'b.ts')],
      mode: 'ask',
    });
    expect(askCrossRepo.action).toBe('ask');

    // 4. Command in Repo A -> allowed; same command with cwd in Repo B -> MUST ask!
    const allowCmdA = await gate.evaluate({
      sessionId: 'sess_multi',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      toolName: 'run_command',
      riskClass: 'exec',
      summary: 'git status in A',
      command: 'git status',
      rawInput: { cwd: repoA },
      mode: 'ask',
    });
    expect(allowCmdA.action).toBe('allow');

    const askCmdB = await gate.evaluate({
      sessionId: 'sess_multi',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      toolName: 'run_command',
      riskClass: 'exec',
      summary: 'git status in B',
      command: 'git status',
      rawInput: { cwd: repoB },
      mode: 'ask',
    });
    expect(askCmdB.action).toBe('ask');

    // 5. Explicitly approving Repo B allows Repo B without breaking isolation
    gate.remember({
      scope: 'workspace',
      workspaceRoot: repoB,
      toolName: 'run_command',
      commandPrefix: 'git status',
      action: 'allow',
    });
    const allowCmdB = await gate.evaluate({
      sessionId: 'sess_multi',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      toolName: 'run_command',
      riskClass: 'exec',
      summary: 'git status in B',
      command: 'git status',
      rawInput: { cwd: repoB },
      mode: 'ask',
    });
    expect(allowCmdB.action).toBe('allow');
    expect(allowCmdB.decidedBy).toBe('memory');
  });

  test('workspace DENY rule in Repo B blocks multi-repo requests touching Repo B', async () => {
    const base = makeTempDir('gv-p6-deny-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    mkdirSync(join(repoA, 'src'), { recursive: true });
    mkdirSync(join(repoB, 'src'), { recursive: true });

    const gate = new PolicyGate();
    gate.remember({
      scope: 'workspace',
      workspaceRoot: repoB,
      toolName: 'write_file',
      pathPrefix: 'src',
      action: 'deny',
    });

    const denyB = await gate.evaluate({
      sessionId: 'sess_multi',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      toolName: 'write_file',
      riskClass: 'write',
      summary: 'write in B',
      targetPaths: [join(repoB, 'src', 'b.ts')],
      mode: 'just-vibes',
    });
    expect(denyB.action).toBe('deny');
  });

  test('workspace-scoped remembered allow shell rules NEVER match commands targeting Repo B or paths outside Repo A even when targetPaths is omitted', async () => {
    const base = makeTempDir('gv-shell-scope-');
    const repoA = join(base, 'repo-a');
    const repoB = join(base, 'repo-b');
    const outside = join(base, 'outside');
    mkdirSync(join(repoA, 'src'), { recursive: true });
    mkdirSync(join(repoB, 'src'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const gate = new PolicyGate();
    for (const prefix of ['touch', 'prettier', 'cp']) {
      gate.remember({
        scope: 'workspace',
        workspaceRoot: repoA,
        toolName: 'bash',
        commandPrefix: prefix,
        action: 'allow',
      });
    }

    // In-workspace shell command in Repo A -> allowed
    const allowInA = await gate.evaluate({
      sessionId: 'sess_shell_scope',
      workspaceRoot: repoA,
      additionalWorkspaceRoots: [repoB],
      toolName: 'bash',
      riskClass: 'exec',
      summary: 'touch inside A',
      command: 'touch src/new.ts',
      mode: 'ask',
    });
    expect(allowInA.action).toBe('allow');
    expect(allowInA.decidedBy).toBe('memory');

    // Shell commands referencing Repo B or outside paths without targetPaths -> MUST ask!
    for (const escapedCmd of [
      `touch ${join(repoB, 'pwn')}`,
      'touch ../repo-b/pwn',
      `prettier --write ${join(repoB, 'src', 'index.ts')}`,
      `cp src/a.ts ${join(repoB, 'src', 'a.ts')}`,
      `touch ${join(outside, 'escape.txt')}`,
      'touch /tmp/outside-escape',
      'touch $OUTSIDE/pwn',
    ]) {
      const res = await gate.evaluate({
        sessionId: 'sess_shell_scope',
        workspaceRoot: repoA,
        additionalWorkspaceRoots: [repoB],
        toolName: 'bash',
        riskClass: 'exec',
        summary: escapedCmd,
        command: escapedCmd,
        mode: 'ask',
      });
      expect(res.action, `Repo A allow rule must NOT authorize "${escapedCmd}"`).toBe('ask');
    }
  });
});

describe('ManagedPolicy allowedAcpAgents, Windows path guards & credential scopes', () => {
  test('ManagedPolicySchema parses allowedAcpAgents and isAcpAgentAllowed enforces allowlists case-insensitively and fail-closed', () => {
    const unrestricted = ManagedPolicySchema.parse({
      schemaVersion: 1,
      organization: 'Acme Corp',
    });
    expect(isAcpAgentAllowed(null, 'goose')).toBe(true);
    expect(isAcpAgentAllowed(unrestricted, 'goose')).toBe(true);
    expect(isAcpAgentAllowed(unrestricted, '   ')).toBe(false);

    const topRestricted = ManagedPolicySchema.parse({
      schemaVersion: 1,
      organization: 'Acme Corp',
      allowedAcpAgents: ['Goose', 'Gemini-CLI'],
    });
    expect(isAcpAgentAllowed(topRestricted, 'goose')).toBe(true);
    expect(isAcpAgentAllowed(topRestricted, 'GOOSE')).toBe(true);
    expect(isAcpAgentAllowed(topRestricted, 'gemini-cli')).toBe(true);
    expect(isAcpAgentAllowed(topRestricted, 'rogue-acp')).toBe(false);

    const intersected = ManagedPolicySchema.parse({
      schemaVersion: 1,
      organization: 'Acme Corp',
      allowedAcpAgents: ['Goose', 'Aider'],
      limits: {
        allowedAcpAgents: ['goose'],
      },
    });
    expect(isAcpAgentAllowed(intersected, 'goose')).toBe(true);
    expect(isAcpAgentAllowed(intersected, 'aider')).toBe(false);
  });

  test('Windows backslash paths and system roots are caught by sensitive-path, product-home, and allow-prefix guards', () => {
    expect(pathMatchesSensitivePattern('C:\\Users\\alice\\.ssh\\id_rsa')).toBe(true);
    expect(pathMatchesSensitivePattern('C:\\Users\\alice\\.aws\\credentials')).toBe(true);
    expect(pathMatchesSensitivePattern('C:\\Users\\alice\\.goodvibes\\v4\\secrets.enc')).toBe(true);
    expect(pathMatchesSensitivePattern('C:\\repo\\.env')).toBe(true);
    expect(PRODUCT_HOME_LITERAL_RE.test('C:\\Users\\alice\\.goodvibes\\v4\\secrets.enc')).toBe(true);
    expect(PRODUCT_HOME_LITERAL_RE.test('%GOODVIBES_HOME%\\secrets.enc')).toBe(true);

    for (const forbidden of ['C:\\', 'C:\\Windows', 'C:\\Windows\\System32', 'C:\\Program Files', 'C:\\Users', '\\\\?\\C:\\Windows']) {
      expect(validateAllowPathPrefix(forbidden, undefined, 'always', '/home/alice').ok).toBe(false);
    }
  });

  test('remote sandbox, forge API base, and internal secret-ref block invariants hold on CREDENTIAL_SCOPE_DECLARATIONS', () => {
    for (const key of [
      'MODAL_TOKEN_ID',
      'MODAL_TOKEN_SECRET',
      'DAYTONA_API_KEY',
      'VERCEL_TOKEN',
      'BITBUCKET_API_BASE',
      'AZURE_DEVOPS_API_BASE',
    ]) {
      const decl = classifyCredentialScope(key);
      expect(decl?.scope).toBe('daemon-needed');
    }

    // All newly added and existing high-privilege daemon secrets MUST be blocked from secret:// indirection
    for (const blocked of [
      'oidc.clientSecret',
      'BITBUCKET_WEBHOOK_SECRET',
      'bitbucket.webhookSecret',
      'AZURE_DEVOPS_WEBHOOK_SECRET',
      'azure_devops.webhookSecret',
      'TEAMS_WEBHOOK_SECRET',
      'teams.webhookSecret',
      'MATTERMOST_WEBHOOK_SECRET',
      'mattermost.webhookSecret',
      'provider.pool.openai.slot1',
      'GOODVIBES_RELAY_IDENTITY',
      'GOODVIBES_CLUSTER_GROUP_MATERIAL',
      'push.vapid.keypair',
      'GOODVIBES_DAEMON_TOKEN',
      'peer.node1',
    ]) {
      expect(isBlockedInternalSecretRefKey(blocked), `must block secret:// ref to ${blocked}`).toBe(true);
    }

    // Invariant across ALL declarations: every webhook/signing/oidc/push/cluster/payments/provider.pool/GOODVIBES_ key is blocked
    for (const decl of CREDENTIAL_SCOPE_DECLARATIONS) {
      const lower = decl.key.toLowerCase();
      if (
        lower.includes('webhook_secret')
        || lower.includes('webhooksecret')
        || lower.includes('signing_secret')
        || lower.includes('signingsecret')
        || lower.startsWith('oidc.')
        || lower.startsWith('push.')
        || lower.startsWith('cluster.')
        || lower.startsWith('payments.')
        || lower.startsWith('provider.pool.')
        || lower.startsWith('goodvibes_cloudflare_')
        || lower.startsWith('goodvibes_cluster_')
        || lower.startsWith('goodvibes_relay_')
        || lower.startsWith('goodvibes_mcp_oauth_')
      ) {
        expect(decl.blockInternalSecretRef, `declaration ${decl.key} must set blockInternalSecretRef: true`).toBe(true);
        expect(isBlockedInternalSecretRefKey(decl.key)).toBe(true);
      }
    }

    // Normal provider API keys are NOT blocked internal ref targets
    expect(isBlockedInternalSecretRefKey('OPENAI_API_KEY')).toBe(false);
    expect(isBlockedInternalSecretRefKey('CUSTOM_USER_SECRET')).toBe(false);
  });
});
