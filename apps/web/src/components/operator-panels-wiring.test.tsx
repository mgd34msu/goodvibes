import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState } from '@goodvibes/client-runtime';
import type { CheckpointRecord, OneUseSecretPromptRecord, SessionRecord } from '@goodvibes/contracts';
import { CredentialsAndAcpPanel } from './CredentialsAndAcpPanel.tsx';
import { EcosystemOpsPanel } from './EcosystemOpsPanel.tsx';
import {
  buildMcpAppFrameUrl,
  extractUiResourceUriFromText,
  McpAppFrame,
} from './McpAppFrame.tsx';
import { SecretPromptModal } from './SecretPromptModal.tsx';
import { SessionTreeAndWorkspacesPanel } from './SessionTreeAndWorkspacesPanel.tsx';

const noop = (): void => {};

const WEB_COMPONENTS_DIR = resolve(import.meta.dir);
const WEB_SRC_DIR = resolve(WEB_COMPONENTS_DIR, '..');

function readComponentSource(relPath: string): string {
  return readFileSync(resolve(WEB_SRC_DIR, relPath), 'utf8');
}

describe('WebUI operator panels lazy loading & RPC wiring', () => {
  test('SessionTreeAndWorkspacesPanel renders multi-repo roots, checkpoint groups, leaf, and suspended state', () => {
    const session: SessionRecord = {
      id: 'sess_multi_1',
      title: 'Multi-repo task',
      driverId: 'native',
      projectId: 'proj_a',
      workspaceRoots: [
        { path: '/work/repo-a', projectId: 'proj_a', role: 'primary', attachedAt: 1000 },
        { path: '/work/repo-b', projectId: 'proj_b', role: 'attached', branchName: 'feat/p6', readOnly: true, attachedAt: 1005 },
      ],
      activeLeafId: 'msg_leaf_999',
      status: 'suspended',
      activeTurnId: 'turn_1',
      createdAt: 1000,
      updatedAt: 2000,
    };
    const cp: CheckpointRecord = {
      id: 'cp_1',
      sessionId: session.id,
      groupId: 'grp_abcdef12',
      repoPath: '/work/repo-b',
      projectId: 'proj_b',
      refName: 'refs/goodvibes/checkpoints/sess_multi_1/cp_1',
      commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
      label: 'Pre-turn multi-repo snapshot',
      createdAt: 1500,
    };
    const state = {
      ...createInitialClientState(),
      sessions: [session],
      checkpointsBySession: { [session.id]: [cp] },
      suspendedBySession: {
        [session.id]: {
          suspensionId: 'susp_1',
          reason: 'Awaiting release approval signal',
          signalName: 'release_go',
          wakeAt: 9_000_000,
          suspendedAt: 2000,
        },
      },
    };

    const html = renderToStaticMarkup(
      <SessionTreeAndWorkspacesPanel
        client={null}
        state={state}
        activeSessionId={session.id}
        onNotify={noop}
      />,
    );

    expect(html).toContain('/work/repo-a');
    expect(html).toContain('/work/repo-b');
    expect(html).toContain('read-only');
    expect(html).toContain('feat/p6');
    expect(html).toContain('group:grp_abcd');
    expect(html).toContain('leaf: msg_leaf_999');
    expect(html).toContain('Awaiting release approval signal');
    expect(html).toContain('release_go');
    expect(html).toContain('data-testid="session-suspension-badge"');

    const src = readComponentSource('components/SessionTreeAndWorkspacesPanel.tsx');
    for (const rpc of [
      'session.workspace.attach',
      'session.workspace.detach',
      'session.signal',
      'session.tree',
      'session.branch.switch',
      'session.branch.summarize',
    ]) {
      expect(src).toContain(`'${rpc}'`);
    }
  });

  test('SecretPromptModal renders masked password input, daemon-needed vault scope, and never touches browser storage', () => {
    const prompt: OneUseSecretPromptRecord = {
      id: 'sp_ui_1',
      sessionId: 'sess_1',
      label: 'Staging API Credential',
      description: 'Required once for verification request',
      allowedToolName: 'http_fetch',
      allowedHost: 'api.staging.test',
      status: 'pending',
      expiresAt: 9_000_000,
      createdAt: 1000,
    };

    const html = renderToStaticMarkup(
      <SecretPromptModal prompt={prompt} client={null} onNotify={noop} />,
    );

    expect(html).toContain('Staging API Credential');
    expect(html).toContain('type="password"');
    expect(html.toLowerCase()).toContain('autocomplete="off"');
    expect(html).toContain('daemon-needed');
    expect(html).toContain('tool: http_fetch');
    expect(html).toContain('host: api.staging.test');

    const src = readComponentSource('components/SecretPromptModal.tsx');
    expect(src).toContain("'secretPrompt.submit'");
    expect(src).toContain("'secretPrompt.cancel'");
    expect(src).toContain("'daemon-needed'");
    expect(src).not.toContain('localStorage.');
    expect(src).not.toContain('sessionStorage.');
    expect(src).not.toContain('dangerouslySetInnerHTML');
  });

  test('McpAppFrame enforces opaque-origin sandbox="allow-scripts", rejects unsafe URIs, and wires MCP Apps RPCs', () => {
    expect(buildMcpAppFrameUrl(undefined, 'demo-srv', 'ui://demo/panel')).toBe(
      '/api/mcp/apps/demo-srv?uri=ui%3A%2F%2Fdemo%2Fpanel',
    );
    expect(buildMcpAppFrameUrl('http://127.0.0.1:4878/', 'demo-srv', 'ui://demo/panel')).toBe(
      'http://127.0.0.1:4878/api/mcp/apps/demo-srv?uri=ui%3A%2F%2Fdemo%2Fpanel',
    );
    expect(buildMcpAppFrameUrl('javascript:alert(1)', 'demo-srv', 'ui://demo/panel')).toBe(
      '/api/mcp/apps/demo-srv?uri=ui%3A%2F%2Fdemo%2Fpanel',
    );
    expect(buildMcpAppFrameUrl('http://127.0.0.1:4878', 'demo-srv', 'ui://demo/panel', 'sess_1', 'a'.repeat(64))).toBe(
      `http://127.0.0.1:4878/api/mcp/apps/demo-srv?uri=ui%3A%2F%2Fdemo%2Fpanel&sessionId=sess_1&navToken=${'a'.repeat(64)}`,
    );
    expect(extractUiResourceUriFromText('Rendered ui://metrics/board for session')).toBe('ui://metrics/board');
    expect(extractUiResourceUriFromText('ui://bad/../escape')).toBeUndefined();

    const html = renderToStaticMarkup(
      <McpAppFrame
        client={null}
        serverId="metrics-mcp"
        resourceUri="ui://metrics/board"
        sessionId="sess_1"
        onNotify={noop}
      />,
    );
    expect(html).toContain('<iframe');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('/api/mcp/apps/metrics-mcp?uri=ui%3A%2F%2Fmetrics%2Fboard');
    expect(html).toContain('navToken=');
    expect(html).not.toContain('allow-same-origin');
    expect(html).not.toContain('allow-top-navigation');

    const rejectedHtml = renderToStaticMarkup(
      <McpAppFrame
        client={null}
        serverId="metrics-mcp"
        resourceUri="javascript:alert(1)"
        onNotify={noop}
      />,
    );
    expect(rejectedHtml).not.toContain('<iframe');
    expect(rejectedHtml).toContain('Refused MCP App render');

    const src = readComponentSource('components/McpAppFrame.tsx');
    expect(src).toContain("'mcp.apps.readResource'");
    expect(src).toContain("'mcp.apps.callTool'");
    expect(src).toContain('ui/update-model-context');
    expect(src).toContain("ev.origin !== 'null'");
    expect(src).not.toContain('dangerouslySetInnerHTML');
  });

  test('CredentialsAndAcpPanel renders first-party ACP hints, built-in ACP presets, and wires ACP + credential pool RPCs', () => {
    const html = renderToStaticMarkup(
      <CredentialsAndAcpPanel client={null} connected={false} onNotify={noop} />,
    );
    expect(html).toContain('gemini-cli');
    expect(html).toContain('aider');
    expect(html).toContain('goose');
    expect(html).toContain('Built-in ACP Presets');
    expect(html).toContain('cursor-agent');
    expect(html).toContain('kiro-cli');
    expect(html).toContain('pi-acp');
    expect(html).toContain('claude-code-acp');
    expect(html).toContain('Register Preset');
    expect(html).toContain('Provider Credential Rotation Pool');
    expect(html).toContain('type="password"');

    const src = readComponentSource('components/CredentialsAndAcpPanel.tsx');
    for (const rpc of [
      'acp.agents.list',
      'acp.agents.install',
      'acp.agents.remove',
      'providers.credentials.list',
      'providers.credentials.add',
      'providers.credentials.remove',
      'providers.credentials.rotate',
      'providers.credentials.test',
    ]) {
      expect(src).toContain(`'${rpc}'`);
    }
  });

  test('EcosystemOpsPanel renders all 4 sections and wires Kanban, Forges, Extended Channels, and Skill Proposals RPCs', () => {
    const kanbanHtml = renderToStaticMarkup(
      <EcosystemOpsPanel client={null} activeProjectId="proj_1" initialSection="kanban" onNotify={noop} />,
    );
    expect(kanbanHtml).toContain('SQLite CAS Kanban Board');
    expect(kanbanHtml).toContain('Inbound Forge Triage Ingest');

    const forgesHtml = renderToStaticMarkup(
      <EcosystemOpsPanel client={null} initialSection="forges" onNotify={noop} />,
    );
    expect(forgesHtml).toContain('Bitbucket Cloud / Server');
    expect(forgesHtml).toContain('Azure DevOps');

    const channelsHtml = renderToStaticMarkup(
      <EcosystemOpsPanel client={null} initialSection="channels" onNotify={noop} />,
    );
    expect(channelsHtml).toContain('Matrix');
    expect(channelsHtml).toContain('Microsoft Teams');
    expect(channelsHtml).toContain('Mattermost');
    expect(channelsHtml).toContain('IRC');

    const proposalsHtml = renderToStaticMarkup(
      <EcosystemOpsPanel client={null} initialSection="proposals" onNotify={noop} />,
    );
    expect(proposalsHtml).toContain('Quarantined Skill Proposals Review Queue');

    const src = readComponentSource('components/EcosystemOpsPanel.tsx');
    for (const rpc of [
      'kanban.cards.list',
      'kanban.cards.create',
      'kanban.cards.move',
      'kanban.cards.claim',
      'kanban.cards.release',
      'kanban.triage.ingest',
      'bitbucket.prs.list',
      'bitbucket.prs.create',
      'bitbucket.issues.list',
      'bitbucket.configure',
      'azdo.prs.list',
      'azdo.prs.create',
      'azdo.workItems.list',
      'azdo.configure',
      'channels.extended.configure',
      'skills.proposals.list',
      'skills.promoteProposal',
      'skills.rejectProposal',
    ]) {
      expect(src).toContain(`'${rpc}'`);
    }
  });

  test('all operator panel WebUI components are strictly lazy-loaded from their parent surfaces', () => {
    const checks: ReadonlyArray<readonly [string, string]> = [
      ['App.tsx', "import('./components/SecretPromptModal.tsx')"],
      ['components/SessionOpsPanel.tsx', "import('./SessionTreeAndWorkspacesPanel.tsx')"],
      ['components/DriversAndContextPanel.tsx', "import('./CredentialsAndAcpPanel.tsx')"],
      ['components/InspectorPanels.tsx', "import('./McpAppFrame.tsx')"],
      ['components/MessageRow.tsx', "import('./McpAppFrame.tsx')"],
      ['components/WorkView.tsx', "import('./EcosystemOpsPanel.tsx')"],
      ['components/LibraryView.tsx', "import('./EcosystemOpsPanel.tsx')"],
      ['components/PlacesView.tsx', "import('./EcosystemOpsPanel.tsx')"],
    ];
    for (const [file, lazyMarker] of checks) {
      const src = readComponentSource(file);
      expect(src).toContain(lazyMarker);
    }
  });
});
