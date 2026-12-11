import type { ApprovalRecord, FleetNodeRecord, PermissionMode, QueuedMessageRecord, ToolActivitySummary } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { ansiBold, ansiDim, ansiItalic, ansiWrap, resolveTuiTheme, type TuiThemePalette } from './themes.ts';

export interface TuiStatusBarInfo {
  readonly driverId: string;
  readonly model?: string | undefined;
  readonly permissionMode: PermissionMode;
  readonly themeId: string;
  readonly gitBranch?: string | undefined;
  readonly activeFleetCount: number;
  readonly pendingApprovals: number;
  readonly queuedCount: number;
}

/** Render a persistent compact ANSI status bar for the terminal header/footer. */
export function renderStatusBar(info: TuiStatusBarInfo, theme: TuiThemePalette = resolveTuiTheme(info.themeId)): string {
  const colorOn = Boolean(theme.accent);
  const parts = [
    ansiWrap(theme.accent, '◆ GoodVibes v4'),
    ansiBold(`${info.driverId}${info.model ? `:${info.model}` : ''}`, colorOn),
    `mode:${ansiWrap(theme.warning, info.permissionMode)}`,
    ...(info.gitBranch ? [`git:${ansiWrap(theme.success, info.gitBranch)}`] : []),
    ...(info.activeFleetCount > 0 ? [`fleet:${ansiWrap(theme.accent, String(info.activeFleetCount))}`] : []),
    ...(info.pendingApprovals > 0 ? [`approvals:${ansiWrap(theme.danger, String(info.pendingApprovals))}`] : []),
    ...(info.queuedCount > 0 ? [`queued:${ansiWrap(theme.accent, String(info.queuedCount))}`] : []),
  ];
  const bar = parts.join(ansiWrap(theme.border, ' │ '));
  return `${ansiWrap(theme.border, '─'.repeat(72))}\n${bar}\n${ansiWrap(theme.border, '─'.repeat(72))}\n`;
}

/** Render a human-readable ANSI tool activity card (never spurious [REDACTED]). */
export function renderToolCard(tool: ToolActivitySummary, theme: TuiThemePalette = resolveTuiTheme()): string {
  const glyph =
    tool.status === 'running'
      ? ansiWrap(theme.accent, '◌')
      : tool.status === 'done'
        ? ansiWrap(theme.success, '✓')
        : ansiWrap(theme.danger, '✗');
  const duration = tool.finishedAt ? ansiWrap(theme.muted, ` (${Math.max(0, tool.finishedAt - tool.startedAt)}ms)`) : '';
  const detail = tool.detail ? `\n    ${ansiWrap(theme.muted, redactLocalText(tool.detail).slice(0, 180))}` : '';
  const error = tool.error ? `\n    ${ansiWrap(theme.danger, redactLocalText(tool.error).slice(0, 180))}` : '';
  return `  ${glyph} ${ansiWrap(theme.code, tool.label)}${duration}${detail}${error}\n`;
}

/** Render an inline terminal approval prompt with single-key shortcuts (`y`/`a`/`w`/`n`). */
export function renderApprovalCard(approval: ApprovalRecord, theme: TuiThemePalette = resolveTuiTheme()): string {
  const border = ansiWrap(theme.warning, '┌─ Approval Required ────────────────────────────────────────────────┐');
  const footer = ansiWrap(theme.warning, '└────────────────────────────────────────────────────────────────────┘');
  const summary = redactLocalText(approval.summary);
  const detail = approval.detail ? `│ ${ansiWrap(theme.muted, redactLocalText(approval.detail).slice(0, 140))}\n` : '';
  const keys = `│ [${ansiWrap(theme.success, 'y')}] once  [${ansiWrap(theme.accent, 'a')}] session  [${ansiWrap(theme.accent, 'w')}] workspace  [${ansiWrap(theme.danger, 'n')}] deny  (/approve ${approval.id})`;
  return `\n${border}\n│ ${ansiWrap(theme.warning, approval.toolName)} (${approval.riskClass}) — ${summary}\n${detail}${keys}\n${footer}\n`;
}

/** Render live queued follow-up messages visibly below the stream. */
export function renderQueuedTray(items: readonly QueuedMessageRecord[], theme: TuiThemePalette = resolveTuiTheme()): string {
  if (items.length === 0) return '';
  const lines = items.map((q, idx) => `  ${ansiWrap(theme.accent, `#${idx + 1}`)} ${q.content.slice(0, 100)}`);
  return `\n${ansiWrap(theme.accent, `▸ Queued Follow-Ups (${items.length})`)}\n${lines.join('\n')}\n`;
}

/** Render styled terminal Markdown (headings, fenced code blocks, inline code, bold, italic, bullets). */
export function renderMarkdownAnsi(markdown: string, theme: TuiThemePalette = resolveTuiTheme()): string {
  const colorOn = Boolean(theme.accent);
  const lines = markdown.split('\n');
  const out: string[] = [];
  let inCodeFence = false;

  for (const raw of lines) {
    const fenceMatch = /^```(.*)$/.exec(raw.trimStart());
    if (fenceMatch) {
      if (!inCodeFence) {
        inCodeFence = true;
        const lang = fenceMatch[1]?.trim() || 'code';
        out.push(ansiWrap(theme.border, `┌─ ${lang} ${'─'.repeat(Math.max(4, 58 - lang.length))}`));
      } else {
        inCodeFence = false;
        out.push(ansiWrap(theme.border, `└${'─'.repeat(62)}`));
      }
      continue;
    }
    if (inCodeFence) {
      out.push(`${ansiWrap(theme.border, '│')} ${ansiWrap(theme.code, raw)}`);
      continue;
    }
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (headingMatch) {
      out.push(ansiWrap(theme.heading, headingMatch[2]!));
      continue;
    }
    if (/^[-*_]{3,}\s*$/.test(raw)) {
      out.push(ansiWrap(theme.border, '─'.repeat(62)));
      continue;
    }
    let line = raw;
    if (line.startsWith('> ')) {
      line = `${ansiWrap(theme.accent, '▎')} ${ansiDim(line.slice(2), colorOn)}`;
    } else if (/^\s*[-*]\s+/.test(line)) {
      line = line.replace(/^(\s*)[-*]\s+/, `$1${ansiWrap(theme.accent, '•')} `);
    }
    // Inline code, bold, italic
    line = line
      .replace(/`([^`]+)`/g, (_m, c: string) => ansiWrap(theme.code, c))
      .replace(/\*\*([^*]+)\*\*/g, (_m, b: string) => ansiBold(b, colorOn))
      .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, (_m, it: string) => ansiItalic(it, colorOn));
    out.push(line);
  }
  return out.join('\n');
}

/** Render the toggleable Agent / Autonomy & Fleet cockpit modal inside the TUI. */
export function renderAgentCockpitPane(
  open: boolean,
  nodes: readonly FleetNodeRecord[],
  extras?: {
    readonly approvals?: readonly ApprovalRecord[] | undefined;
    readonly theme?: TuiThemePalette | undefined;
  },
): string {
  if (!open) return '[Agent/Autonomy cockpit collapsed]\n';
  const theme = extras?.theme ?? resolveTuiTheme();
  const header = ansiWrap(theme.accent, '┌─ Agent / Autonomy & Fleet Cockpit ─────────────────────┐') + '\n';
  const body = nodes.length === 0
    ? '│ No active subagents or external harnesses running.     │\n'
    : nodes.map((n) => `│ ${n.status === 'running' ? ansiWrap(theme.success, '●') : ansiWrap(theme.muted, '○')} ${n.label} [${n.status}] (${n.driverId ?? n.kind})`).join('\n') + '\n';
  const approvals = extras?.approvals ?? [];
  const appBlock = approvals.length > 0
    ? `│ ${ansiWrap(theme.warning, `Pending Approvals (${approvals.length}):`)} ${approvals.map((a) => `${a.id}:${a.toolName}`).join(', ')}\n`
    : '';
  const footer = ansiWrap(theme.accent, '└────────────────────────────────────────────────────────┘') + '\n';
  return `${header}${body}${appBlock}${footer}`;
}
