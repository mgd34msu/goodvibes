import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OneUseSecretPromptRecord } from '@goodvibes/contracts';
import { buildMcpAppFrameUrl, McpAppFrame } from './McpAppFrame.tsx';
import { SecretPromptCard } from './SecretPromptCard.tsx';

const noop = (): void => {};

const WEB_COMPONENTS_DIR = resolve(import.meta.dir);
const WEB_SRC_DIR = resolve(WEB_COMPONENTS_DIR, '..');

function readComponentSource(relPath: string): string {
  return readFileSync(resolve(WEB_SRC_DIR, relPath), 'utf8');
}

describe('WebUI operator panels lazy loading & RPC wiring', () => {
  test('A secret the agent asks for is typed into a masked field and never kept in the browser', () => {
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

    const src = readComponentSource('components/SecretPromptCard.tsx');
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
});
