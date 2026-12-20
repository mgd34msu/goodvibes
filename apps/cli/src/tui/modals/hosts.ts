import type { EnvironmentPowerState, RouteKind } from '@goodvibes/client-runtime';
import { formatRouteTierBadge } from '../../cli-hosts.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  clipText,
  drawList,
  finishModal,
  fitModalPresetHeight,
  inset,
  insetLines,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  type InsetLine,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';

export const HOST_ROUTE_TIERS: readonly RouteKind[] = [
  'loopback',
  'lan',
  'tailnet',
  'relay',
  'public',
  'ssh',
];

export interface HostModalEntry {
  readonly id: string;
  readonly label: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly relayUrl?: string | undefined;
  readonly routeTier: RouteKind;
  readonly status: 'online' | 'draining' | 'sleeping' | 'offline';
  readonly powerState: EnvironmentPowerState;
  readonly active: boolean;
  readonly connection: string;
  readonly isDefault?: boolean | undefined;
  readonly saved?: boolean | undefined;
  readonly tokenRef?: string | undefined;
}

export interface HostFormModalState {
  readonly label: string;
  readonly url: string;
  readonly relayUrl: string;
  readonly routeTier: RouteKind;
  readonly isDefault: boolean;
  readonly focusedField: 0 | 1 | 2 | 3 | 4;
}

export function filterHostModalEntries(
  hosts: readonly HostModalEntry[],
  query: string,
): HostModalEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...hosts];
  return hosts.filter((h) => {
    const tier = formatRouteTierBadge(h.routeTier).toLowerCase();
    return (
      h.id.toLowerCase().includes(q)
      || h.label.toLowerCase().includes(q)
      || h.url.toLowerCase().includes(q)
      || tier.includes(q)
      || h.routeTier.toLowerCase().includes(q)
      || h.powerState.toLowerCase().includes(q)
      || h.status.toLowerCase().includes(q)
      || (h.relayUrl?.toLowerCase().includes(q) ?? false)
    );
  });
}

function formatEditableField(val: string, focused: boolean, placeholder: string): string {
  const safe = sanitizeModalInput(val);
  if (focused) {
    return safe ? `${safe}▏` : '▏';
  }
  return safe || placeholder;
}

export function buildHostsModal(input: {
  readonly mode: 'browse' | 'form';
  readonly hosts: readonly HostModalEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly confirmRemoveId?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly powerSummary?: string | undefined;
  readonly form?: HostFormModalState | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterHostModalEntries(input.hosts, input.query);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];

  const hints = input.mode === 'form'
    ? [['↑↓/tab', 'field'], ['←→', 'cycle'], ['⏎', 'save'], ['esc', 'back']] as const
    : input.confirmRemoveId
      ? [['y/⏎', 'confirm remove'], ['n/esc', 'cancel']] as const
      : [['↑↓', 'move'], ['⏎', 'switch'], ['ctrl+n', 'add'], ['ctrl+d', 'remove'], ['ctrl+r', 'refresh'], ['esc', 'close']] as const;

  const activeHost = input.hosts.find((h) => h.active);
  const sub = activeHost
    ? `${sanitizeModalInput(activeHost.label)} · ${formatRouteTierBadge(activeHost.routeTier)} · ${activeHost.powerState}`
    : `${input.hosts.length} host${input.hosts.length === 1 ? '' : 's'}`;

  const frame = beginModal(input.cols, input.rows, {
    title: 'Hosts & Remote Daemons',
    sub,
    hints,
    height: fitModalPresetHeight(input.rows, 'workspace'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const innerW = Math.max(1, frame.r - frame.l + 1);
  const twoCol = !frame.canvas.compact && innerW >= 72;

  if (input.mode === 'form') {
    const f: HostFormModalState = input.form ?? {
      label: '',
      url: '',
      relayUrl: '',
      routeTier: 'tailnet',
      isDefault: false,
      focusedField: 0,
    };
    const formRows: KitRow[] = [
      { header: 'save host profile (0600 hosts.json)' },
      {
        label: 'Label',
        right: formatEditableField(f.label, f.focusedField === 0, 'e.g. prod-gpu'),
        selected: f.focusedField === 0,
        hitId: 'host-field:0',
      },
      {
        label: 'Daemon URL',
        right: formatEditableField(f.url, f.focusedField === 1, 'wss://host:4878/ws'),
        selected: f.focusedField === 1,
        hitId: 'host-field:1',
      },
      {
        label: 'Relay URL',
        right: formatEditableField(f.relayUrl, f.focusedField === 2, 'optional wss://relay...'),
        selected: f.focusedField === 2,
        hitId: 'host-field:2',
      },
      {
        label: 'Route Tier',
        right: `◀ ${formatRouteTierBadge(f.routeTier)} ▶`,
        selected: f.focusedField === 3,
        hitId: 'host-field:3',
      },
      {
        label: 'Default Host',
        right: `◀ ${f.isDefault ? 'yes' : 'no'} ▶`,
        selected: f.focusedField === 4,
        hitId: 'host-field:4',
      },
    ];

    let curTop = frame.top;
    if (input.statusNotice && curTop < frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(sanitizeModalInput(input.statusNotice), innerW), {
        fg: tokens.warning,
        bold: true,
      });
      curTop += 1;
    }

    if (twoCol) {
      const listX1 = frame.l + Math.floor(innerW * 0.56);
      const res = drawList(frame.canvas, { rows: formRows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
      frame.hintRight = scrollCountText(res.above, res.below);
      const detailW = frame.r - (listX1 + 3) + 1;
      const detailH = Math.max(4, frame.bottom - curTop + 1);
      if (detailW >= 12 && detailH >= 4) {
        const p = inset(frame.canvas, listX1 + 3, curTop, detailW, detailH);
        const lines: InsetLine[] = [
          { text: 'Saved Host Profile', style: { fg: tokens.text, bold: true } },
          { text: 'Stored in <dataDir>/hosts.json (mode 0600)', style: { fg: tokens.brand } },
          { text: '' },
          { text: '• Remote hosts require wss:// or https://.', style: { fg: tokens.textMuted } },
          { text: '• Plaintext ws:// / http:// allowed for loopback only.', style: { fg: tokens.textMuted } },
          { text: '• Credentials are never saved in plaintext.', style: { fg: tokens.textMuted } },
        ];
        insetLines(frame.canvas, p, p.l, p.top, lines);
      }
    } else {
      const res = drawList(frame.canvas, { rows: formRows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
      frame.hintRight = scrollCountText(res.above, res.below);
    }
    return finishModal(frame);
  }

  searchRow(
    frame,
    frame.top,
    input.query,
    'Filter hosts by label, id, URL, tier, or power state',
    `${filtered.length}/${input.hosts.length} host${input.hosts.length === 1 ? '' : 's'}`,
  );

  const bodyTop = Math.min(frame.bottom, frame.top + 2);
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: 'No hosts match. Press Ctrl+N to add a host profile.', muted: true }]
    : filtered.map((h, idx) => {
        const tierBadge = formatRouteTierBadge(h.routeTier);
        const mark = h.active
          ? '●'
          : h.powerState === 'sleeping' || h.status === 'draining'
            ? '◐'
            : h.status === 'offline'
              ? '○'
              : '◇';
        const markFg = h.active
          ? tokens.success
          : h.powerState === 'sleeping' || h.status === 'draining'
            ? tokens.warning
            : tokens.textFaint;
        const labelSuffix = h.isDefault ? ' ★' : '';
        return {
          mark,
          markFg,
          label: `${sanitizeModalInput(h.label)}${labelSuffix}`,
          desc: sanitizeModalInput(h.url),
          right: `${tierBadge} · ${h.powerState}`,
          rightFg: h.active ? tokens.success : tokens.textFaint,
          selected: idx === clamped,
          current: h.active,
          hitId: `host:${idx}`,
        };
      });

  if (twoCol) {
    const listX1 = frame.l + Math.floor(innerW * 0.56);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const detailW = frame.r - (listX1 + 3) + 1;
    const detailH = Math.max(4, frame.bottom - bodyTop + 1);
    if (detailW >= 12 && detailH >= 4) {
      const p = inset(frame.canvas, listX1 + 3, bodyTop, detailW, detailH);
      const noticeLines: InsetLine[] = [];
      if (input.confirmRemoveId) {
        noticeLines.push(
          { text: `Remove saved profile "${sanitizeModalInput(input.confirmRemoveId)}"? (y/⏎ confirm · n/esc cancel)`, style: { fg: tokens.warning, bold: true } },
          { text: '' },
        );
      } else if (input.statusNotice) {
        noticeLines.push(
          { text: sanitizeModalInput(input.statusNotice), style: { fg: tokens.success, bold: true } },
          { text: '' },
        );
      }
      const detailLines: InsetLine[] = [
        ...noticeLines,
        ...(focused
          ? [
              { text: sanitizeModalInput(focused.label), style: { fg: tokens.text, bold: true } },
              { text: `${sanitizeModalInput(focused.id)}${focused.active ? ' · active' : ''}${focused.isDefault ? ' · default' : ''}`, style: { fg: focused.active ? tokens.success : tokens.brand } },
              { text: '' },
              { text: `URL: ${sanitizeModalInput(focused.url)}`, style: { fg: tokens.textMuted } },
              ...(focused.relayUrl ? [{ text: `Relay: ${sanitizeModalInput(focused.relayUrl)}`, style: { fg: tokens.textMuted } }] : []),
              { text: `Route Tier: ${formatRouteTierBadge(focused.routeTier)}`, style: { fg: tokens.textMuted } },
              { text: `Power State: ${focused.powerState} (${focused.status})`, style: { fg: focused.powerState === 'online' ? tokens.success : tokens.warning } },
              { text: `Connection: ${sanitizeModalInput(focused.connection)}`, style: { fg: tokens.textFaint } },
              ...(focused.saved ? [{ text: 'Profile: saved in hosts.json (0600)', style: { fg: tokens.textFaint } }] : []),
              ...(focused.tokenRef ? [{ text: `Auth Ref: ${sanitizeModalInput(focused.tokenRef)}`, style: { fg: tokens.textFaint } }] : []),
              ...(input.powerSummary ? [{ text: '' }, { text: `Local Power: ${sanitizeModalInput(input.powerSummary)}`, style: { fg: tokens.textFaint } }] : []),
            ]
          : [{ text: 'Select a host to switch active daemon, or press Ctrl+N to save a host profile.', style: { fg: tokens.textFaint } }]),
      ];
      insetLines(frame.canvas, p, p.l, p.top, detailLines);
    }
  } else {
    let curTop = bodyTop;
    if (input.confirmRemoveId && curTop < frame.bottom) {
      frame.canvas.put(
        frame.l,
        curTop,
        clipText(`Remove "${sanitizeModalInput(input.confirmRemoveId)}"? y/n`, innerW),
        { fg: tokens.warning, bold: true },
      );
      curTop += 1;
    } else if (input.statusNotice && curTop < frame.bottom) {
      frame.canvas.put(frame.l, curTop, clipText(sanitizeModalInput(input.statusNotice), innerW), {
        fg: tokens.success,
        bold: true,
      });
      curTop += 1;
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}
