import type { EnvironmentPowerState, RouteKind } from '@goodvibes/client-runtime';
import {
  ADDRESS_EXAMPLE,
  emptyHost,
  formatRouteTierBadge,
  HOW_TO_GET_ADDRESS,
  reachedOver,
  type TypedHost,
} from '@goodvibes/client-runtime/hosts';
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
  tailText,
  wrapLines,
  type InsetLine,
  type KitRow,
} from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';
import { noticeLine } from './notice.ts';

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

/** The rows of the form from the top: name, address, relay, reached over, default, pairing code. */
export type HostField = 0 | 1 | 2 | 3 | 4 | 5;

export interface HostFormModalState extends TypedHost {
  readonly focusedField: HostField;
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

/** A host of the user's that wasn't called yet has no state to show. */
const stateOf = ({ powerState, status }: HostModalEntry): string =>
  powerState === 'unknown' ? 'not called yet' : status === powerState ? powerState : `${powerState}, ${status}`;

export function buildHostsModal(input: {
  readonly mode: 'browse' | 'form';
  readonly hosts: readonly HostModalEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly confirmRemoveId?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly powerSummary?: string | undefined;
  readonly form?: HostFormModalState | undefined;
  /** Where the cursor stands in the text of the row it is on. */
  readonly cursor?: number | undefined;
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
    ? [
        ['↑↓/tab', 'field'], ...(input.form?.focusedField === 3 || input.form?.focusedField === 4 ? [['←→', 'other value']] as const : []),
        ['⏎', 'save'], ['esc', 'back'],
      ] as const
    : input.confirmRemoveId
      ? [['y/⏎', 'confirm remove'], ['n/esc', 'cancel']] as const
      : [['↑↓', 'move'], ['⏎', 'switch'], ['ctrl+n', 'add'], ['ctrl+d', 'remove'], ['ctrl+r', 'refresh'], ['esc', 'close']] as const;

  const activeHost = input.hosts.find((h) => h.active);
  const sub = activeHost
    ? `${sanitizeModalInput(activeHost.label)} · ${formatRouteTierBadge(activeHost.routeTier)} · ${activeHost.powerState}`
    : `${input.hosts.length} host${input.hosts.length === 1 ? '' : 's'}`;

  const frame = beginModal(input.cols, input.rows, {
    title: 'Hosts',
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
    const f: HostFormModalState = input.form ?? { ...emptyHost(), focusedField: 0 };
    const listX1 = twoCol ? frame.l + Math.floor(innerW * 0.56) : frame.r;
    const room = Math.max(8, listX1 - frame.l - 'Address of a relay'.length - 3);
    const over = reachedOver(f);
    const typedOrShown = (text: string, field: HostField, whenEmpty: string): Pick<KitRow, 'typed' | 'right'> => f.focusedField === field
      ? { typed: { text, cursor: input.cursor ?? text.length } } : { right: tailText(sanitizeModalInput(text), room) || whenEmpty };
    const formRows: KitRow[] = [
      { header: 'another computer with GoodVibes' },
      {
        label: 'Name',
        ...typedOrShown(f.label, 0, 'e.g. prod-gpu'),
        selected: f.focusedField === 0,
        hitId: 'host-field:0',
      },
      {
        label: 'Address',
        ...typedOrShown(f.url, 1, ADDRESS_EXAMPLE),
        selected: f.focusedField === 1,
        hitId: 'host-field:1',
      },
      {
        label: 'Address of a relay',
        // There is a secret in the text for a relay.
        ...typedOrShown(f.relayUrl.replace(/(?<=^gvrelay1\..*)./gs, '•'), 2, 'none, or gvrelay1.…'),
        selected: f.focusedField === 2,
        hitId: 'host-field:2',
      },
      {
        label: 'Reached over',
        right: `◀ ${over ? formatRouteTierBadge(over) : 'by its address'} ▶`,
        selected: f.focusedField === 3,
        hitId: 'host-field:3',
      },
      {
        label: 'Default',
        right: `◀ ${f.isDefault ? 'yes' : 'no'} ▶`,
        selected: f.focusedField === 4,
        hitId: 'host-field:4',
      },
      {
        label: 'Pairing code',
        ...typedOrShown(f.pairingCode, 5, 'from "goodvibes pair" there'),
        selected: f.focusedField === 5,
        hitId: 'host-field:5',
      },
    ];

    let curTop = frame.top;
    const notice = input.statusNotice ? noticeLine(input.statusNotice, tokens) : undefined;
    for (const line of notice ? wrapLines(notice.text, innerW) : []) {
      if (curTop >= frame.bottom) break;
      frame.canvas.put(frame.l, curTop, line, notice?.style);
      curTop += 1;
    }

    if (twoCol) {
      const res = drawList(frame.canvas, { rows: formRows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
      frame.hintRight = scrollCountText(res.above, res.below);
      const detailW = frame.r - (listX1 + 3) + 1;
      const detailH = Math.max(4, frame.bottom - curTop + 1);
      if (detailW >= 12 && detailH >= 4) {
        const p = inset(frame.canvas, listX1 + 3, curTop, detailW, detailH);
        const lines: InsetLine[] = [
          { text: `The address begins with https:// or wss://. ${HOW_TO_GET_ADDRESS}`, style: { fg: tokens.textMuted } },
          { text: '' },
          { text: 'It is kept in hosts.json, which only you can read. Keep keys and passwords out of the address.', style: { fg: tokens.textMuted } },
          { text: '' },
          { text: 'GoodVibes opens on the default host as long as it can be reached.', style: { fg: tokens.textMuted } },
          { text: '' },
          { text: 'To pair this computer with it, run "goodvibes pair" there and enter the code here. A code works once and for 5 minutes.', style: { fg: tokens.textMuted } },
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
    'Search the hosts',
    `${filtered.length}/${input.hosts.length} host${input.hosts.length === 1 ? '' : 's'}`,
  );

  const bodyTop = Math.min(frame.bottom, frame.top + 2);
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: 'No host with this name. Ctrl+N adds one.', muted: true }]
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
          right: `${tierBadge} · ${stateOf(h)}`,
          rightFg: h.active ? tokens.success : tokens.textFaint,
          selected: idx === clamped,
          current: h.active,
          hitId: `host:${idx}`,
          of: h.id,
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
          { text: `Remove the host "${sanitizeModalInput(input.confirmRemoveId)}"? (y/⏎ remove · n/esc keep)`, style: { fg: tokens.warning, bold: true } },
          { text: '' },
        );
      } else if (input.statusNotice) {
        noticeLines.push(noticeLine(input.statusNotice, tokens), { text: '' });
      }
      const detailLines: InsetLine[] = [
        ...noticeLines,
        ...(focused
          ? [
              { text: sanitizeModalInput(focused.label), style: { fg: tokens.text, bold: true } },
              { text: `${sanitizeModalInput(focused.id)}${focused.active ? ' · in use' : ''}${focused.isDefault ? ' · default' : ''}`, style: { fg: focused.active ? tokens.success : tokens.brand } },
              { text: '' },
              { text: `Address: ${sanitizeModalInput(focused.url)}`, style: { fg: tokens.textMuted } },
              ...(focused.relayUrl ? [{ text: `Relay: ${sanitizeModalInput(focused.relayUrl)}`, style: { fg: tokens.textMuted } }] : []),
              { text: `Reached over: ${formatRouteTierBadge(focused.routeTier)}`, style: { fg: tokens.textMuted } },
              { text: `State: ${stateOf(focused)}`, style: { fg: focused.powerState === 'online' ? tokens.success : tokens.warning } },
              { text: `Connection: ${sanitizeModalInput(focused.connection)}`, style: { fg: tokens.textFaint } },
              ...(focused.saved ? [{ text: 'You added it. Ctrl+D removes it.', style: { fg: tokens.textFaint } }] : []),
              ...(focused.saved
                ? [{
                    text: focused.tokenRef?.startsWith('env:')
                      ? `Its key comes from the variable ${sanitizeModalInput(focused.tokenRef.slice('env:'.length))}.`
                      : focused.tokenRef ? 'This computer is paired with it.' : 'This computer is not paired with it yet.',
                    style: { fg: tokens.textFaint },
                  }]
                : []),
              ...(input.powerSummary ? [{ text: '' }, { text: sanitizeModalInput(input.powerSummary), style: { fg: tokens.textFaint } }] : []),
            ]
          : [{ text: 'Enter goes on with the selected host. Ctrl+N adds one.', style: { fg: tokens.textFaint } }]),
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
      const notice = noticeLine(input.statusNotice, tokens);
      frame.canvas.put(frame.l, curTop, clipText(notice.text, innerW), notice.style);
      curTop += 1;
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}
