import { formRows, maskLaunchArgs } from './mcp-form-rows.js';
import { mcpTrustWords } from '@goodvibes/engine/platform/platform/mcp/trust-words';
import type { RegisteredTool } from '@goodvibes/engine/platform/platform/mcp';
import type { McpWorkspaceRow, McpWorkspaceServerRow, McpWorkspaceFormField } from '../mcp-workspace-model.js';
import { activeTokens } from './theme.js';
import { beginModal, finishModal, searchRow, scrollCountText, type KitHint, type ModalFrame, type SurfaceLayer } from './surface-kit.js';
import { drawList, type KitRow } from './surface-kit-list.js';
import { panel } from './surface-kit-parts.js';
import { drawTextBlock, splitPanes, textBlockHeight, type TextLine } from './surface-kit-extra.js';
export interface McpWorkspaceView {
  readonly mode: 'browse' | 'form' | 'delete-confirm' | 'reload-confirm';
  readonly rows: readonly McpWorkspaceRow[];
  readonly visibleRows: readonly McpWorkspaceRow[];
  readonly servers: readonly McpWorkspaceServerRow[];
  readonly tools: readonly RegisteredTool[];
  readonly selectedRow: McpWorkspaceRow | null;
  readonly selectedServer: McpWorkspaceServerRow | null;
  readonly selectedIndex: number;
  readonly formIndex: number;
  readonly formFields: readonly McpWorkspaceFormField<'confirm'>[];
  readonly query: string;
  readonly loadingTools: boolean;
  readonly editingServerName: string | null;
  readonly status: string;
  readonly statusTone?: 'info' | 'warning' | 'error' | undefined;
}
/** Both terminal products paint the same MCP workspace, with explicit copy and status policies. */
export function createMcpWorkspaceRenderer(policy: {
  readonly formWriteHelp: string;
  readonly configHelp: string;
  readonly removeHelp: string;
  readonly reloadHelp: string;
  readonly browseEnter: string;
  readonly freshnessLabel: string;
  readonly originLabel: (source: McpWorkspaceServerRow['source']) => string;
}) {
  function serverOriginLabel(source: McpWorkspaceServerRow['source']): string {
    return policy.originLabel(source);
  }

  function hintsFor(workspace: McpWorkspaceView): KitHint[] {
    if (workspace.mode === 'form')
      return [
        ['↑↓', 'field'],
        ['←→', 'cycle'],
        ['type', 'edit'],
        ['⏎', 'save or cancel row'],
        ['esc', 'back'],
      ];
    if (workspace.mode === 'delete-confirm')
      return [
        ['y', 'remove'],
        ['n', 'cancel'],
        ['esc', 'back'],
      ];
    if (workspace.mode === 'reload-confirm')
      return [
        ['y', 'reload'],
        ['n', 'cancel'],
        ['esc', 'back'],
      ];
    const hints: KitHint[] = [
      ['↑↓', 'move'],
      ['⏎', policy.browseEnter],
      ['type', 'search'],
      ['ctrl+n', 'add'],
      ['del', 'remove'],
      ['ctrl+r', 'reload'],
      ['ctrl+t', 'tools'],
    ];
    if (workspace.selectedServer?.isRemoteHttp) {
      hints.push(['ctrl+o', 'sign in']);
    }
    if ((workspace.selectedServer?.driftedToolCount ?? 0) > 0) {
      hints.push(['ctrl+p', 'approve tools']);
    }
    return hints;
  }

  function renderMcpWorkspacePackageText(): string {
    return [
      'MCP servers',
      'Filter servers and actions',
      '<n> of <total>',
      '<n> tools',
      'Servers',
      'Actions',
      '<connected>/<servers> connected',
      'No configured servers',
      'No servers match',
      'quarantined',
      '<n> drifted',
      'auth required',
      'offline',
      'project config',
      'global config',
      'external config',
      'runtime',
      'Add server',
      'Edit server',
      'Remove server',
      'Reload MCP runtime',
      'Sign in (OAuth)',
      'Approve updated tools',
      'sign in',
      'approve tools',
      'Adding an MCP server',
      'Editing server: <server>',
      policy.formWriteHelp,
      policy.configHelp,
      policy.removeHelp,
      policy.reloadHelp,
      'No MCP rows available.',
      'No rows match "<query>".',
      '(runtime only; no launch config found)',
      '(none)',
      '(empty)',
      'Status: <status>',
      'Tools: loading',
      'Tools for <server>: <count>',
      'Tools: <count>',
      'Loading the tool list from connected MCP servers.',
      'No tools yet: they show here when the selected server connects (Ctrl+T reads them again).',
      'The selected server offers no tools (Ctrl+T reads them again).',
      'Cancel and return to the server browser',
      '<n> more lines',
      ...(['browse', 'form', 'delete-confirm', 'reload-confirm'] as const).flatMap((mode) =>
        hintsFor({ mode } as McpWorkspaceView).map(([, action]) => action),
      ),
    ].join('\n');
  }

  function browseRows(workspace: McpWorkspaceView): KitRow[] {
    const t = activeTokens();
    const rows: KitRow[] = [];
    const visible = workspace.visibleRows;
    const servers = visible.filter((row) => row.type === 'server');
    rows.push({
      header: 'Servers',
      headerRight: `${workspace.servers.filter((s) => s.connected).length}/${workspace.servers.length} connected`,
    });
    if (servers.length === 0) {
      rows.push({ label: workspace.servers.length === 0 ? 'No configured servers' : 'No servers match', muted: true });
    }
    let sawAction = false;
    visible.forEach((row: McpWorkspaceRow, index) => {
      const selected = workspace.mode === 'browse' && index === workspace.selectedIndex;
      if (row.type === 'server') {
        const driftedCount = row.server.driftedToolCount ?? 0;
        const right = row.server.quarantineReason
          ? 'quarantined'
          : driftedCount > 0
            ? `${driftedCount} drifted`
            : row.server.oauthRequired
              ? 'auth required'
              : row.server.connected
                ? ''
                : row.server.connectionState ?? 'offline';
        const rightFg = row.server.quarantineReason
          ? t.error
          : driftedCount > 0 || row.server.oauthRequired
            ? t.warning
            : t.textFaint;
        rows.push({
          label: row.server.name,
          desc: serverOriginLabel(row.server.source),
          mark: row.server.connected ? '●' : '○',
          markFg: row.server.connected ? t.success : t.warning,
          right,
          rightFg,
          selected,
        });
        return;
      }
      if (!sawAction) {
        rows.push({ header: 'Actions' });
        sawAction = true;
      }
      rows.push({ label: row.label, mark: '+', markFg: t.info, selected });
    });
    return rows;
  }

  function detailLines(workspace: McpWorkspaceView): TextLine[] {
    const t = activeTokens();
    const title = (text: string): TextLine => ({ text, style: { fg: t.text, bold: true } });
    const body = (text: string): TextLine => ({ text, style: { fg: t.textMuted } });
    const lines: TextLine[] = [];
    const selected = workspace.selectedRow;
    if (!selected) {
      lines.push(body(workspace.query ? `No rows match "${workspace.query}".` : 'No MCP rows available.'));
    } else if (selected.type === 'action') {
      lines.push(title(selected.label), body(selected.detail));
    } else {
      const server = selected.server;
      lines.push(
        title(server.name),
        {
          text: `${server.connected ? 'connected' : server.connectionState ?? 'offline'} · ${serverOriginLabel(server.source)} · ${policy.freshnessLabel} ${server.freshness}`,
          style: { fg: server.connected ? t.success : t.warning },
        },
        ...(server.connectionDetail ? [body(server.connectionDetail)] : []),
        { text: '' },
        body(`Role ${server.role} · it ${mcpTrustWords(server.trustMode)}`),
        body(
          server.url
            ? `Endpoint ${server.url}`
            : `Command ${server.command ? `${server.command}${server.args?.length ? ` ${maskLaunchArgs(server.args).join(' ')}` : ''}` : '(runtime only; no launch config found)'}`,
        ),
        body(`Allowed paths ${server.allowedPaths.length > 0 ? server.allowedPaths.join(', ') : 'any (none set, so paths are not checked)'}`),
        body(`Allowed hosts ${server.allowedHosts.length > 0 ? server.allowedHosts.join(', ') : 'any (none set, so addresses are not checked)'}`),
        body(`Tool rules ${server.toolRules?.length
          ? server.toolRules.map((rule) => `${rule.rule} ${rule.toolName} (${rule.source === 'session' ? 'this session' : 'config'}${rule.inEffect ? '' : ', overridden by a deny'})`).join(', ')
          : '(none)'}`),
      );
      if ((server.driftedToolCount ?? 0) > 0) {
        const driftedList = server.driftedTools?.length ? server.driftedTools.join(', ') : `${server.driftedToolCount} tool(s)`;
        lines.push({
          text: `Schema drift: ${driftedList} changed since pinning and are held until approved (Ctrl+P or "Approve updated tools").`,
          style: { fg: t.warning },
        });
      }
      if (server.oauthRequired) {
        lines.push({
          text: `Auth required: sign in with OAuth${server.oauthIssuer ? ` (${server.oauthIssuer})` : ''} (Ctrl+O or "Sign in (OAuth)").`,
          style: { fg: t.warning },
        });
      }
      if (server.quarantineReason) {
        lines.push({
          text: `Quarantine: ${server.quarantineReason}${server.quarantineDetail ? ` - ${server.quarantineDetail}` : ''}`,
          style: { fg: t.error },
        });
      }
    }
    lines.push({ text: '' });
    const server = workspace.selectedServer?.name;
    const tools = server ? workspace.tools.filter((tool) => tool.serverName === server) : workspace.tools;
    lines.push(
      title(workspace.loadingTools ? 'Tools: loading' : server ? `Tools for ${server}: ${tools.length}` : `Tools: ${tools.length}`),
    );
    if (tools.length === 0) {
      lines.push(
        body(
          workspace.loadingTools
            ? 'Loading the tool list from connected MCP servers.'
            : workspace.selectedServer?.connected
              ? 'The selected server offers no tools (Ctrl+T reads them again).'
              : 'No tools yet: they show here when the selected server connects (Ctrl+T reads them again).',
        ),
      );
    } else {
      for (const tool of tools) {
        lines.push({
          text: `${tool.toolName}${server ? '' : ` (${tool.serverName})`}${tool.description ? `  ${tool.description}` : ''}`,
          style: { fg: t.textMuted },
        });
      }
    }
    return lines;
  }

  function formLines(workspace: McpWorkspaceView): TextLine[] {
    const t = activeTokens();
    const field = workspace.formFields[workspace.formIndex];
    // The selected field's help leads: it is what the user needs right now.
    return [
      ...(field
        ? [{ text: field.label, style: { fg: t.text, bold: true } }, { text: field.help, style: { fg: t.textMuted } }, { text: '' }]
        : []),
      {
        text: workspace.editingServerName ? `Editing server: ${workspace.editingServerName}` : 'Adding an MCP server',
        style: { fg: t.text, bold: true },
      },
      { text: policy.formWriteHelp, style: { fg: t.textMuted } },
      { text: '' },
      { text: policy.configHelp, style: { fg: t.textFaint } },
    ];
  }

  function drawPanel(f: ModalFrame, split: ReturnType<typeof splitPanes>, lines: readonly TextLine[]): void {
    const t = activeTokens();
    const p = panel(f.canvas, split.panelX, split.panelY, split.panelW, split.panelH);
    const width = p.r - p.l + 1;
    const need = textBlockHeight(lines, width);
    const room = p.bottom - p.top + 1;
    if (need <= room) {
      drawTextBlock(f.canvas, p.l, p.top, width, lines, p.bottom);
      return;
    }
    // Keep the last panel row for an honest count of what did not fit.
    drawTextBlock(f.canvas, p.l, p.top, width, lines, p.bottom - 1);
    f.canvas.put(p.l, p.bottom, `${need - room + 1} more lines`, { fg: t.textFaint });
  }

  function renderMcpWorkspace(workspace: McpWorkspaceView, screenWidth: number, screenHeight: number): SurfaceLayer {
    const t = activeTokens();
    const crumbs =
      workspace.mode === 'form'
        ? [workspace.editingServerName ? 'Edit server' : 'Add server']
        : workspace.mode === 'delete-confirm'
          ? ['Remove server']
          : workspace.mode === 'reload-confirm'
            ? ['Reload MCP runtime']
            : [];
    const f = beginModal(screenWidth, screenHeight, { title: 'MCP servers', crumbs, hints: hintsFor(workspace) });

    // Status sits under both panes, wrapped in full.
    const status: TextLine[] = [
      {
        text: `Status: ${workspace.status}`,
        style: {
          fg: workspace.statusTone === 'error'
            ? t.error
            : workspace.statusTone === 'warning'
              ? t.warning
              : t.textMuted,
        },
      },
    ];
    const statusRows = textBlockHeight(status, f.r - f.l + 1);
    const bodyBottom = f.bottom - statusRows - 1;
    drawTextBlock(f.canvas, f.l, bodyBottom + 2, f.r - f.l + 1, status, f.bottom);

    let top = f.top;
    if (workspace.mode === 'browse') {
      const total = workspace.rows.length;
      searchRow(
        f,
        top,
        workspace.query,
        'Filter servers and actions',
        workspace.query ? `${workspace.visibleRows.length} of ${total}` : `${workspace.tools.length} tools`,
      );
      top += 2;
    }

    if (workspace.mode === 'delete-confirm') {
      const split = splitPanes(f.l, f.r, top, bodyBottom, 0.45, 3);
      drawList(f.canvas, {
        rows: [
          {
            label: `Remove ${workspace.editingServerName ?? '(unknown)'}`,
            danger: true,
            selected: true,
            mark: '✕',
            markFg: t.error,
            right: 'y',
          },
          { label: 'Cancel and return to the server browser', right: 'n' },
        ],
        top: split.top,
        bottom: split.bottom,
        x0: split.x0,
        x1: split.x1,
      });
      drawPanel(f, split, [
        { text: `Remove configured server: ${workspace.editingServerName ?? '(unknown)'}`, style: { fg: t.text, bold: true } },
        {
          text: 'This removes the selected writable project or global config entry and reloads the MCP runtime.',
          style: { fg: t.textMuted },
        },
        { text: '' },
        { text: policy.removeHelp, style: { fg: t.warning } },
      ]);
      return finishModal(f);
    }

    if (workspace.mode === 'reload-confirm') {
      const split = splitPanes(f.l, f.r, top, bodyBottom, 0.45, 3);
      drawList(f.canvas, {
        rows: [
          { label: 'Reload the MCP runtime', selected: true, mark: '↻', right: 'y' },
          { label: 'Cancel and return to the server browser', right: 'n' },
        ],
        top: split.top,
        bottom: split.bottom,
        x0: split.x0,
        x1: split.x1,
      });
      drawPanel(f, split, [
        { text: 'Reload MCP runtime', style: { fg: t.text, bold: true } },
        { text: 'Reconnects every configured MCP server from the current project and global config.', style: { fg: t.textMuted } },
        { text: '' },
        { text: policy.reloadHelp, style: { fg: t.warning } },
      ]);
      return finishModal(f);
    }

    const rows = workspace.mode === 'form' ? formRows(workspace) : browseRows(workspace);
    const split = splitPanes(f.l, f.r, top, bodyBottom, 0.45);
    const res = drawList(f.canvas, { rows, top: split.top, bottom: split.bottom, x0: split.x0, x1: split.x1 });
    f.hintRight = scrollCountText(res.above, res.below);
    drawPanel(f, split, workspace.mode === 'form' ? formLines(workspace) : detailLines(workspace));
    return finishModal(f);
  }
  return { renderMcpWorkspace, renderMcpWorkspacePackageText };
}
