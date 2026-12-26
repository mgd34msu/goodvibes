import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { createInitialClientState } from '@goodvibes/client-runtime';
import type { CheckpointRecord, OneUseSecretPromptRecord, SessionRecord } from '@goodvibes/contracts';
import { AcpAgentsPanel } from './AcpAgentsPanel.tsx';
import { buildMcpAppFrameUrl, McpAppFrame } from './McpAppFrame.tsx';
import { SecretPromptCard } from './SecretPromptCard.tsx';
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

  test('SecretPromptCard renders masked password input, daemon-needed vault scope, and never touches browser storage', () => {
    const prompt: OneUseSecretPromptRecord = {
      id: 'sp_ui_1',
      sessionId: 'sess_1',
      label: 'Staging API Credential',
      description: 'Required once for verification request',
      status: 'pending',
      expiresAt: 9_000_000,
      createdAt: 1000,
    };

    const html = renderToStaticMarkup(
      <SecretPromptCard prompt={prompt} client={null} onNotify={noop} />,
    );

    expect(html).toContain('Staging API Credential');
    expect(html).toContain('type="password"');
    expect(html.toLowerCase()).toContain('autocomplete="off"');
    expect(html).toContain('daemon-needed');

    const src = readComponentSource('components/SecretPromptCard.tsx');
    expect(src).toContain("'secretPrompt.submit'");
    expect(src).toContain("'secretPrompt.cancel'");
    expect(src).toContain("'daemon-needed'");
    for (const text of [src, readComponentSource('lib/secret-drafts.ts')]) {
      expect(text).not.toContain('localStorage.');
      expect(text).not.toContain('sessionStorage.');
    }
    expect(src).not.toContain('dangerouslySetInnerHTML');
  });

  test('McpAppFrame keeps the page apart from the web app with sandbox="allow-scripts", at an address of the service only', () => {
    const panel = { server: 'demo-srv', uri: 'ui://demo/panel' };
    expect(buildMcpAppFrameUrl(undefined, panel)).toBe('/api/mcp/apps/demo-srv?uri=ui%3A%2F%2Fdemo%2Fpanel');
    expect(buildMcpAppFrameUrl('http://127.0.0.1:4878/', panel)).toBe(
      'http://127.0.0.1:4878/api/mcp/apps/demo-srv?uri=ui%3A%2F%2Fdemo%2Fpanel',
    );
    expect(buildMcpAppFrameUrl('javascript:alert(1)', panel)).toBe('/api/mcp/apps/demo-srv?uri=ui%3A%2F%2Fdemo%2Fpanel');
    expect(buildMcpAppFrameUrl('http://127.0.0.1:4878', panel, 'sess_1', 'a'.repeat(64))).toBe(
      `http://127.0.0.1:4878/api/mcp/apps/demo-srv?uri=ui%3A%2F%2Fdemo%2Fpanel&sessionId=sess_1&navToken=${'a'.repeat(64)}`,
    );

    const html = renderToStaticMarkup(
      <McpAppFrame client={null} page={{ server: 'metrics-mcp', uri: 'ui://metrics/board' }} sessionId="sess_1" />,
    );
    expect(html).toContain('<iframe');
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('/api/mcp/apps/metrics-mcp?uri=ui%3A%2F%2Fmetrics%2Fboard');
    expect(html).toContain('navToken=');
    expect(html).not.toContain('allow-same-origin');
    expect(html).not.toContain('allow-top-navigation');
  });

  test('AcpAgentsPanel renders first-party ACP hints, built-in ACP presets, and wires the ACP RPCs', () => {
    const html = renderToStaticMarkup(
      <AcpAgentsPanel client={null} connected={false} onNotify={noop} />,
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

    const src = readComponentSource('components/AcpAgentsPanel.tsx');
    for (const rpc of ['acp.agents.list', 'acp.agents.install', 'acp.agents.remove']) {
      expect(src).toContain(`'${rpc}'`);
    }
  });

  test('all operator panel WebUI components are strictly lazy-loaded from their parent surfaces', () => {
    const checks: ReadonlyArray<readonly [string, string]> = [
      ['components/ChatView.tsx', "import('./SecretPromptCard.tsx')"],
      ['components/SessionOpsPanel.tsx', "import('./SessionTreeAndWorkspacesPanel.tsx')"],
      ['components/DriversAndContextPanel.tsx', "import('./AcpAgentsPanel.tsx')"],
      ['components/McpServerPages.tsx', "import('./McpAppFrame.tsx')"],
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
