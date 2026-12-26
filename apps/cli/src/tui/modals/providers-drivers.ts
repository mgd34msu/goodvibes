import { basename } from 'node:path';
import { rankProviders } from '@goodvibes/client-runtime';
import {
  ACCOUNT_STATE_LABELS,
  CONNECTION_FORMAT_NAMES,
  connectionKeyLine,
  isSigningIn,
  isSignInOver,
  KEEPS_CONVERSATIONS,
  keyHoldLine,
  mcpServerAfterCallsLine,
  mcpServerNeedLabel,
  mcpServerSignInLine,
  offersSignIn,
  PROGRAM_NAMES,
  programAccountLine,
  programServerNote,
  programSetupAction,
  programVersionLine,
  updateForTerminal,
  type Connection,
  type KeyHold,
  type McpServerAfterCalls,
  type McpServerSignIn,
  type McpServerVariable,
  type ProgramAccountStatus,
  type ProgramRef,
  type ProgramServer,
  type ProgramServerAction,
  type ProgramServerRef,
  type ProgramSetup,
  type ProgramSignIn,
  type SignInField,
  type SignInMethod,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { sanitizeDisplayText } from '../ansi-sanitize.ts';
import type { SurfaceLayer } from '../cell-grid.ts';
import {
  beginModal,
  clipText,
  drawList,
  drawTabs,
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
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import { canRemoveMcpField, isMcpSecret, isRemovedMcpField, mcpFieldText, mcpFormFields, type McpForm } from '../mcp-form.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { getDisplayWidth } from '../width.ts';
import { safeIsoTime, safeIsoTimestamp, sanitizeModalInput } from './layout.ts';
import { NOT_LOADED, noticeLine } from './notice.ts';

// ---------------------------------------------------------------------------
// 5. Two-Column MCP Workspace Modal
// ---------------------------------------------------------------------------

export interface McpWorkspaceServerEntry extends McpServerSignIn {
  readonly id: string;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly scope: 'project' | 'global';
  /** Folder of the project it is for, when that is not the project of the open session. */
  readonly otherProject?: string | undefined;
  readonly status: 'connected' | 'reconnecting' | 'offline' | 'disconnected' | 'error';
  readonly toolCount: number;
  readonly target: string;
  readonly lastError?: string | undefined;
  readonly lastAttemptAt?: number | undefined;
  readonly nextRetryAt?: number | undefined;
  readonly attemptCount?: number | undefined;
  readonly afterCalls?: McpServerAfterCalls | undefined;
  /** New and changed tools, not used before the user says so. */
  readonly changedTools?: readonly string[] | undefined;
  readonly variables?: readonly McpServerVariable[] | undefined;
}

/** Which projects get the tools of a server. */
export function mcpProjectText(server: { readonly scope: 'project' | 'global'; readonly otherProject?: string | undefined }): string {
  if (server.scope === 'global') return 'all projects';
  return server.otherProject ? `project ${sanitizeModalInput(basename(server.otherProject))}` : 'this project';
}

export function filterMcpServers(
  servers: readonly McpWorkspaceServerEntry[],
  query: string,
): McpWorkspaceServerEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...servers];
  const score = (s: McpWorkspaceServerEntry): number => {
    const id = s.id.toLowerCase();
    const target = s.target.toLowerCase();
    if (id === q) return 100;
    if (id.startsWith(q)) return 85;
    if (id.includes(q)) return 70;
    if (target.includes(q)) return 40;
    return 0;
  };
  return servers
    .map((s) => ({ s, sc: score(s) }))
    .filter((x) => x.sc > 0)
    .sort((a, b) => b.sc - a.sc)
    .map((x) => x.s);
}

export function buildMcpWorkspaceModal(input: {
  readonly mode: 'browse' | 'form' | 'sign-in';
  readonly servers: readonly McpWorkspaceServerEntry[];
  readonly query: string;
  readonly selectedIndex: number;
  readonly confirmRemoveId?: string | undefined;
  readonly statusNotice?: string | undefined;
  /** The list could not be loaded, and the notice says why. */
  readonly isNotLoaded?: boolean | undefined;
  readonly programSignIn?: ProgramSignInView | undefined;
  readonly codeDraft?: string | undefined;
  readonly form?: McpForm & { readonly editingId?: string | undefined; readonly focusedField: number } | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  if (input.mode === 'form' && input.form) {
    const f = input.form;
    const notice = input.statusNotice ? noticeLine(input.statusNotice, tokens) : undefined;
    const fields = mcpFormFields(f);
    const current = fields[f.focusedField];
    const frame = beginModal(input.cols, input.rows, {
      title: 'MCP Workspace',
      crumbs: [f.editingId ? `Edit ${f.editingId}` : 'Add Server'],
      hints: [
        ['tab', 'next field'],
        ['←→', typeof current === 'number' ? (isMcpSecret(f, current) ? 'show value' : 'make secret') : 'cycle'],
        ...(canRemoveMcpField(f, current) ? [['ctrl+d', isRemovedMcpField(f, current) ? 'keep' : 'remove']] satisfies KitHint[] : []),
        ['⏎', 'save'], ['esc', 'back'],
      ],
      width: Math.min(76, Math.max(44, input.cols - 6)),
      height: fitModalPresetHeight(input.rows, 'compact'),
      center: true,
      tokens,
      isLight: input.isLight,
    });
    const innerW = Math.max(12, frame.r - frame.l + 1);
    const maxValW = Math.max(10, innerW - 20);
    const formatEditable = (raw: string, whenEmpty: string, focused: boolean): string => {
      const clean = sanitizeModalInput(raw);
      if (!clean) return focused ? `${whenEmpty}▏` : whenEmpty;
      if (focused) {
        const avail = Math.max(1, maxValW - 1);
        const visible = getDisplayWidth(clean) > avail
          ? `…${tailText(clean, Math.max(1, avail - 1))}`
          : clean;
        return `${visible}▏`;
      }
      return clipText(clean, maxValW);
    };
    const rows: KitRow[] = fields.map((field, at) => {
      const selected = at === f.focusedField;
      const place = { selected, hitId: `mcp-field:${at}` };
      if (field === 'scope') return { label: 'Used in', right: `◀ ${mcpProjectText(f)} ▶`, ...place };
      if (field === 'transport') return { label: 'Transport', right: `◀ ${f.transport} ▶`, ...place };
      const { label, text, whenEmpty } = mcpFieldText(f, field);
      return { label: sanitizeModalInput(label), right: formatEditable(text, whenEmpty, selected), ...place };
    });
    // What is said about the form has its place, however many fields there are.
    const noticeRows = notice ? Math.min(3, wrapLines(notice.text, innerW).length) : 0;
    const formBottom = Math.min(Math.max(frame.top, frame.bottom - noticeRows), frame.top + rows.length - 1);
    const shown = drawList(frame.canvas, { rows, top: frame.top, bottom: formBottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(shown.above, shown.below);
    if (notice && formBottom + 1 <= frame.bottom) {
      const cardTop = formBottom + 2;
      const cardH = frame.bottom - cardTop + 1;
      if (cardH >= 3) {
        const p = inset(frame.canvas, frame.l, cardTop, innerW, cardH);
        insetLines(frame.canvas, p, p.l, p.top, [notice]);
      } else {
        const noticeRow = Math.min(frame.bottom, formBottom + 1);
        const wrapped = wrapLines(notice.text, innerW);
        let y = noticeRow;
        for (const wl of wrapped) {
          if (y > frame.bottom) break;
          frame.canvas.put(frame.l, y, clipText(wl, innerW), notice.style);
          y += 1;
        }
      }
    }
    return finishModal(frame);
  }
  if (input.mode === 'sign-in' && input.programSignIn) {
    const frame = beginModal(input.cols, input.rows, {
      title: 'MCP Workspace',
      hints: programSignInHints(input.programSignIn),
      height: fitModalPresetHeight(input.rows, 'standard'),
      center: true,
      tokens,
      isLight: input.isLight,
    });
    const p = inset(frame.canvas, frame.l, frame.top, Math.max(1, frame.r - frame.l + 1), Math.max(1, frame.bottom - frame.top + 1));
    insetLines(frame.canvas, p, p.l, p.top, [
      ...(input.statusNotice ? [noticeLine(input.statusNotice, tokens)] : []),
      ...programSignInLines(input.programSignIn, input.codeDraft ?? '', tokens),
    ]);
    return finishModal(frame);
  }

  const filtered = filterMcpServers(input.servers, input.query);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  const signInLine = focused && mcpServerSignInLine(focused);
  const isForSignIn = focused !== undefined && offersSignIn(focused);
  const isForKey = focused?.needsKey !== undefined;
  const isElsewhere = focused !== undefined && isSigningIn(focused) && focused.signIn?.isElsewhere === true;
  const isNeedy = (s: McpWorkspaceServerEntry): boolean => mcpServerNeedLabel(s) !== undefined;
  const whatToPress = isForSignIn
    ? `Press Enter to sign in${isForKey ? ', or Ctrl+E to give it a key' : ''}.`
    : isForKey ? `Press Enter to give it ${focused?.needsKey === 'refused' ? 'another' : 'a'} key.` : 'Press Ctrl+X to sign out.';
  const afterCallsLine = mcpServerAfterCallsLine(focused?.afterCalls);
  const frame = beginModal(input.cols, input.rows, {
    title: 'MCP Workspace',
    hints: [
      ...(isElsewhere ? [] : [['⏎', isForSignIn ? 'sign in' : isForKey ? 'key' : 'reconnect']] satisfies KitHint[]),
      ...(signInLine && !isForSignIn && !isForKey ? [['ctrl+x', 'sign out']] satisfies KitHint[] : []),
      ...(input.servers.some((s) => s.changedTools) ? [['ctrl+t', 'use changed tools']] satisfies KitHint[] : []),
      ['ctrl+n', 'add'], ['ctrl+e', isForSignIn && isForKey ? 'key' : 'edit'], ['ctrl+d', 'del'], ['ctrl+o', 'import'], ['ctrl+r', 'reload'], ['esc', 'close'],
    ],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Filter MCP servers by id or target', `${filtered.length} servers`);

  const bodyTop = frame.top + 2;
  /** What keeps a server from being used, as one word or two. */
  const obstacleOf = (s: McpWorkspaceServerEntry): string | undefined =>
    mcpServerNeedLabel(s) ?? (s.status === 'connected' ? undefined : s.status);
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: input.isNotLoaded ? NOT_LOADED : 'No MCP servers configured. Press Ctrl+N to add or Ctrl+O to import .mcp.json.', muted: true }]
    : filtered.map((s, idx) => {
        const obstacle = obstacleOf(s);
        return {
          mark: !obstacle
            ? '●'
            : isNeedy(s) || s.status === 'reconnecting'
              ? '◐'
              : s.status === 'offline' || s.status === 'error'
                ? '✕'
                : '○',
          markFg: !obstacle
            ? tokens.success
            : isNeedy(s) || s.status === 'reconnecting'
              ? tokens.warning
              : s.status === 'offline' || s.status === 'error'
                ? tokens.error
                : tokens.textFaint,
          label: s.id,
          desc: `${s.transport} · ${mcpProjectText(s)}`,
          right: obstacle
            ?? (s.changedTools?.length ? `${s.toolCount} tools, ${s.changedTools.length} new` : `${s.toolCount} tools`),
          selected: idx === clamped,
          danger: input.confirmRemoveId === s.id,
          hitId: `mcp:${idx}`,
        };
      });
  const signInFg = focused?.signIn?.state === 'failed' ? tokens.error : isForSignIn || isForKey ? tokens.warning : tokens.success;

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.54);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const noticeLines: InsetLine[] = input.statusNotice ? [noticeLine(input.statusNotice, tokens), { text: '' }] : [];
    const confirmLines: InsetLine[] = focused && input.confirmRemoveId === focused.id
      ? [{ text: `⚠ Remove "${focused.id}"? Press y or Enter to confirm, or n / Esc to cancel.`, style: { fg: tokens.error, bold: true } }, { text: '' }]
      : [];
    const focusedStatusFg = focused
      ? !obstacleOf(focused)
        ? tokens.success
        : isNeedy(focused) || focused.status === 'reconnecting'
          ? tokens.warning
          : focused.status === 'offline' || focused.status === 'error'
            ? tokens.error
            : tokens.brand
      : tokens.brand;
    const lines: InsetLine[] = [
      ...confirmLines,
      ...noticeLines,
      ...(focused
        ? [
            { text: focused.id, style: { fg: tokens.text, bold: true } },
            { text: `${focused.transport} · ${obstacleOf(focused) ?? focused.status}`, style: { fg: focusedStatusFg } },
            ...(signInLine
              ? [
                  { text: '' },
                  { text: sanitizeModalInput(signInLine), style: { fg: signInFg } },
                  ...(isElsewhere ? [] : [{ text: whatToPress, style: { fg: tokens.textFaint } }]),
                ]
              : []),
            ...(afterCallsLine ? [{ text: '' }, { text: afterCallsLine, style: { fg: tokens.brand } }] : []),
            { text: '' },
            { text: `Used in: ${focused.otherProject ? sanitizeModalInput(focused.otherProject) : mcpProjectText(focused)}`, style: { fg: tokens.textMuted } },
            { text: `Target: ${redactLocalText(focused.target)}`, style: { fg: tokens.textMuted } },
            { text: `Tools discovered: ${focused.toolCount}`, style: { fg: tokens.textMuted } },
            ...(focused.key && !isForKey ? [{ text: `Key: saved, sent in ${sanitizeModalInput(focused.key.header ?? 'Authorization')}`, style: { fg: tokens.textMuted } }] : []),
            ...(focused.variables ? [{ text: `Variables: ${focused.variables.map(({ name }) => sanitizeModalInput(name)).join(', ')}`, style: { fg: tokens.textMuted } }] : []),
            ...(focused.lastError
              ? [
                  { text: '' },
                  { text: `Error: ${redactLocalText(focused.lastError)}`, style: { fg: tokens.error } },
                ]
              : []),
            ...(focused.status !== 'connected' && !isNeedy(focused) && focused.attemptCount !== undefined && focused.attemptCount > 0
              ? [
                  {
                    text: focused.nextRetryAt
                      ? `Retry attempt #${focused.attemptCount} · next ${safeIsoTime(focused.nextRetryAt)}`
                      : `Retry attempts: ${focused.attemptCount}`,
                    style: { fg: tokens.textMuted },
                  },
                ]
              : []),
            ...(focused.status !== 'connected' && !isForSignIn && !isForKey
              ? [{ text: 'Press Enter to reconnect now.', style: { fg: tokens.textFaint } }]
              : []),
            ...(focused.changedTools
              ? [
                  { text: '' },
                  {
                    text: focused.changedTools.length > 0
                      ? `New or changed tools, not used yet: ${focused.changedTools.join(', ')}`
                      : 'Its tools changed.',
                    style: { fg: tokens.warning },
                  },
                  { text: 'Press Ctrl+T to use them.', style: { fg: tokens.textFaint } },
                ]
              : []),
          ]
        : [{ text: 'MCP servers run out-of-process and expose tools gated by PolicyGate.', style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.confirmRemoveId && curTop <= frame.bottom) {
      const confirmBanner = `⚠ Remove "${input.confirmRemoveId}"? Press y/Enter to confirm, n/Esc to cancel.`;
      frame.canvas.put(frame.l, curTop, clipText(confirmBanner, innerW), { fg: tokens.error, bold: true });
      curTop += 1;
    }
    if (input.statusNotice && curTop <= frame.bottom) {
      const notice = noticeLine(input.statusNotice, tokens);
      frame.canvas.put(frame.l, curTop, clipText(notice.text, innerW), notice.style);
      curTop += 1;
    }
    const say = (text: string, fg: TuiThemeTokens['text']): void => {
      // Two rows stay for the list.
      const room = Math.max(1, frame.bottom - curTop - 1);
      for (const line of wrapLines(sanitizeModalInput(text), innerW).slice(0, room)) {
        if (curTop > frame.bottom) break;
        frame.canvas.put(frame.l, curTop, clipText(line, innerW), { fg });
        curTop += 1;
      }
    };
    if (focused && signInLine) say(`${focused.id}: ${signInLine}`, signInFg);
    if (focused && afterCallsLine) say(`${focused.id}: ${afterCallsLine}`, tokens.brand);
    if (focused?.lastError) {
      say(`✕ ${focused.id} (${focused.status}): ${redactLocalText(focused.lastError)}`, tokens.error);
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 15. Providers & Auth Workspace Modal (`/providers`, `/login`)
// ---------------------------------------------------------------------------

export type ProviderFilterTab = 'all' | 'subscriptions' | 'configured' | 'unconfigured';

export type SubscriptionAuthKind = 'openai-codex' | 'github-copilot';

/** One way to sign in to an outside program, or the program alone when there is none from here. */
export interface ProgramAccountEntry {
  readonly account: ProgramRef;
  readonly status: ProgramAccountStatus;
  readonly method?: SignInMethod | undefined;
}

/** The sign-in to an outside program that is on screen. */
export interface ProgramSignInView {
  readonly name: string;
  readonly signIn: ProgramSignIn;
  /** The fields of a form that are filled in; the next one is asked for. */
  readonly filled: Readonly<Record<string, string>>;
}

export interface ProviderModalEntry {
  readonly id: string;
  readonly displayName: string;
  readonly protocol?: string | undefined;
  readonly defaultBaseUrl?: string | undefined;
  readonly apiKeyEnv?: string | undefined;
  readonly altApiKeyEnv?: string | undefined;
  readonly configured: boolean;
  readonly hold?: KeyHold | undefined;
  readonly localOnly?: boolean | undefined;
  readonly subscriptionProvider?: SubscriptionAuthKind | undefined;
  readonly program?: ProgramAccountEntry | undefined;
  /** A proxy or model server of the person's own; `new` is the row that adds one. */
  readonly connection?: Connection | 'new' | undefined;
  readonly defaultModels: readonly string[];
  readonly modelCount?: number | undefined;
}

/** The row that adds a connection. `problem`: why `providers.json` can't be read. */
export function newConnectionEntry(problem: string | undefined): ProviderModalEntry {
  return { id: ' new', displayName: problem ?? 'a proxy or model server of your own', connection: 'new', configured: false, defaultModels: [] };
}

export interface ProviderOAuthModalState {
  readonly flowId: string;
  readonly provider: SubscriptionAuthKind;
  readonly kind: 'pkce' | 'device-code';
  readonly authorizationUrl?: string | undefined;
  readonly verificationUri?: string | undefined;
  readonly userCode?: string | undefined;
  readonly localCallbackListening?: boolean | undefined;
  readonly expiresInSec?: number | undefined;
  readonly message?: string | undefined;
}

function hasOwnSignIn(entry: ProviderModalEntry): boolean {
  return entry.subscriptionProvider !== undefined || entry.program !== undefined;
}

/** The field a form asks for now. */
export function fieldToFill({ signIn, filled }: ProgramSignInView): SignInField | undefined {
  return signIn.step?.kind === 'form' ? signIn.step.fields.find(({ name }) => filled[name] === undefined) : undefined;
}

export function filterProviderModalEntries(
  providers: readonly ProviderModalEntry[],
  query: string,
  filter: ProviderFilterTab,
): ProviderModalEntry[] {
  const q = query.trim().toLowerCase();
  const base = providers.filter((p) => {
    if (p.connection === 'new') return filter === 'all' && 'add a connection proxy model server'.includes(q);
    if (filter === 'subscriptions' && !hasOwnSignIn(p)) return false;
    if (filter === 'configured' && !p.configured) return false;
    if (filter === 'unconfigured' && p.configured) return false;
    if (!q) return true;
    const displayLabel = (p.displayName ?? p.id).toLowerCase();
    return (
      p.id.toLowerCase().includes(q)
      || displayLabel.includes(q)
      || (p.apiKeyEnv ?? '').toLowerCase().includes(q)
      || (hasOwnSignIn(p) ? 'subscription oauth login'.includes(q) : false)
      || (p.defaultModels ?? []).some((m) => m.toLowerCase().includes(q))
    );
  });
  const toRankable = (list: readonly ProviderModalEntry[]) =>
    rankProviders(
      list.map((p) => ({
        id: p.id,
        displayName: p.displayName ?? p.id,
        configured: p.configured,
        subscriptionProvider: hasOwnSignIn(p),
        entry: p,
      })),
      q,
    ).map((r) => r.entry);

  if (!q) {
    return [...base.filter(({ connection }) => connection), ...toRankable(base.filter(({ connection }) => !connection))];
  }

  const exactMatches: ProviderModalEntry[] = [];
  const directMatches: ProviderModalEntry[] = [];
  const modelOnlyMatches: ProviderModalEntry[] = [];
  for (const p of base) {
    const id = p.id.toLowerCase();
    const displayLabel = (p.displayName ?? p.id).toLowerCase();
    if (id === q || displayLabel === q) {
      exactMatches.push(p);
    } else if (
      id.includes(q)
      || displayLabel.includes(q)
      || (p.apiKeyEnv ?? '').toLowerCase().includes(q)
      || (hasOwnSignIn(p) ? 'subscription oauth login'.includes(q) : false)
    ) {
      directMatches.push(p);
    } else {
      modelOnlyMatches.push(p);
    }
  }
  return [
    ...toRankable(exactMatches),
    ...toRankable(directMatches),
    ...toRankable(modelOnlyMatches),
  ];
}

function isSignInElsewhere({ signIn }: ProgramAccountStatus): boolean {
  return signIn?.isElsewhere === true && !isSignInOver(signIn);
}

function programAccountLines({ status, method }: ProgramAccountEntry, showsEmail: boolean, tokens: TuiThemeTokens): InsetLine[] {
  const isSignedIn = status.state === 'signed-in';
  const said = (text: string): string => sanitizeDisplayText(text);
  const offersSignInHere = method !== undefined && !isSignInElsewhere(status);
  return [
    { text: said(method ? `${status.name} (${method.label})` : status.name), style: { fg: tokens.text, bold: true } },
    { text: said(programAccountLine(status)), style: { fg: isSignedIn ? tokens.success : tokens.warning } },
    ...(status.email ? [{ text: showsEmail ? said(status.email) : 'Ctrl+E shows the email.', style: { fg: tokens.textMuted } }] : []),
    ...(method?.description ? [{ text: said(method.description), style: { fg: tokens.textMuted } }] : []),
    { text: '' },
    ...(isSignInElsewhere(status) ? [{ text: 'A sign-in is running on another device.', style: { fg: tokens.textMuted } }] : []),
    ...(offersSignInHere ? [{ text: `Press Enter to sign in${isSignedIn ? ' with another account' : ''}.`, style: { fg: tokens.brand } }] : []),
    ...(offersSignInHere ? [{ text: 'Running conversations of this account end then. They go on with your next message.', style: { fg: tokens.textFaint } }] : []),
    ...(status.canSignOut ? [{ text: 'Ctrl+X signs out.', style: { fg: tokens.textFaint } }] : []),
    ...(status.leftOutServers?.length
      ? [{ text: said(`MCP servers not used in GoodVibes: ${status.leftOutServers.join(', ')}. Ctrl+S uses them again.`), style: { fg: tokens.textMuted } }]
      : []),
    ...(status.help ? [{ text: said(status.help), style: { fg: tokens.textMuted } }] : []),
  ];
}

function holdOf({ connection, hold }: ProviderModalEntry): KeyHold | undefined {
  return typeof connection === 'object' ? connection.hold : hold;
}

function providerStatusLine(entry: ProviderModalEntry, tokens: TuiThemeTokens): InsetLine {
  const hold = holdOf(entry);
  if (hold) {
    return { text: `Status: ● ${entry.subscriptionProvider ? 'sign-in' : 'key'} ${keyHoldLine(hold)}`, style: { fg: tokens.warning } };
  }
  return {
    text: `Status: ${entry.configured ? '● signed in / configured' : '○ not configured'}`,
    style: { fg: entry.configured ? tokens.success : tokens.warning },
  };
}

function connectionLines(connection: Connection | 'new', entry: ProviderModalEntry, tokens: TuiThemeTokens): InsetLine[] {
  if (connection === 'new') {
    return [
      { text: 'Connections', style: { fg: tokens.text, bold: true } },
      { text: 'Proxies and model servers of your own: on this computer, in your network or on the internet. Their models are in the model picker.', style: { fg: tokens.textMuted } },
      { text: '' },
      { text: 'Press Enter to add one.', style: { fg: tokens.brand } },
    ];
  }
  const said = (text: string): string => sanitizeDisplayText(text);
  return [
    { text: said(connection.name), style: { fg: tokens.text, bold: true } },
    { text: said(connection.address), style: { fg: tokens.brand } },
    { text: said(`${CONNECTION_FORMAT_NAMES[connection.format]} · ${connectionKeyLine(connection)}`), style: { fg: entry.configured && !connection.hold ? tokens.textMuted : tokens.warning } },
    ...(connection.problem ? [{ text: said(`Not used: ${connection.problem}`), style: { fg: tokens.warning } }] : []),
    { text: '' },
    { text: `Press Enter to test, change or remove it${entry.configured ? ', or Ctrl+O for its models' : ''}.`, style: { fg: tokens.brand } },
  ];
}

function programSignInHints(view: ProgramSignInView): KitHint[] {
  const { step } = view.signIn;
  switch (step?.kind) {
    case 'page':
      return step.needsConsent
        ? [['⏎', 'open the page'], ['ctrl+y', 'copy link'], ['n', 'do not open it'], ['esc', 'cancel']]
        : [...(step.bringsBack ? [['⏎', 'send'] as const] : []), ['ctrl+y', 'copy link'], ['esc', 'cancel']];
    case 'code':
      return [['ctrl+y', 'copy code'], ['esc', 'cancel']];
    case 'form':
      return [['⏎', 'next'], ['esc', 'cancel']];
    default:
      return [['esc', 'cancel']];
  }
}

function programSignInLines(view: ProgramSignInView, typed: string, tokens: TuiThemeTokens): InsetLine[] {
  const { name, signIn } = view;
  const { step } = signIn;
  const shown = typed ? '•'.repeat(Math.min(28, typed.length)) : '';
  const field = fieldToFill(view);
  const lines: InsetLine[] = [
    { text: sanitizeDisplayText(`Signing in to ${name}`), style: { fg: tokens.text, bold: true } },
    { text: sanitizeDisplayText(signIn.message ?? 'Starting the sign-in…'), style: { fg: tokens.brand } },
  ];
  if (step?.kind === 'page') {
    if (step.bringsBack) {
      lines.push({ text: `${step.bringsBack === 'code' ? 'Code from the page' : 'Address the browser ended on'}: ▏ ${shown}▌`, style: { fg: tokens.text } });
    }
    lines.push({ text: sanitizeDisplayText(step.url), style: { fg: tokens.textMuted } });
  } else if (step?.kind === 'code') {
    lines.push(
      { text: `Page: ${sanitizeDisplayText(step.url)}`, style: { fg: tokens.textMuted } },
      { text: `Code: ${sanitizeDisplayText(step.code)}`, style: { fg: tokens.success, bold: true } },
    );
  } else if (field) {
    const label = sanitizeDisplayText(field.label);
    lines.push(
      { text: `${label}${field.isOptional ? ' (optional)' : ''}: ▏ ${field.isSecret ? shown : sanitizeDisplayText(typed)}▌`, style: { fg: tokens.text } },
      ...(field.isStored ? [{ text: 'A value is stored. Enter keeps it.', style: { fg: tokens.textFaint } }] : []),
    );
  }
  return lines;
}

export function buildProvidersModal(input: {
  readonly providers: readonly ProviderModalEntry[];
  readonly query: string;
  readonly filter: ProviderFilterTab;
  readonly selectedIndex: number;
  readonly mode: 'browse' | 'set-key' | 'oauth-pending' | 'sign-in';
  readonly keyDraft: string;
  readonly setKeyTarget?: { readonly id: string; readonly displayName: string; readonly apiKeyEnv?: string | undefined } | undefined;
  readonly codeDraft?: string | undefined;
  readonly oauthInfo?: ProviderOAuthModalState | undefined;
  readonly programSignIn?: ProgramSignInView | undefined;
  readonly showsEmail?: boolean | undefined;
  readonly refreshing?: boolean | undefined;
  readonly statusNotice?: string | undefined;
  readonly isNotLoaded?: boolean | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const filtered = filterProviderModalEntries(input.providers, input.query, input.filter);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  const providerCount = input.providers.filter((p) => p.connection !== 'new').length;
  const configuredCount = input.providers.filter((p) => p.configured).length;
  const subCount = input.providers.filter(hasOwnSignIn).length;
  const foundCount = filtered.filter((p) => p.connection !== 'new').length;

  const rows: KitRow[] = filtered.map((p, idx) => {
    const place = { selected: idx === clamped, hitId: `prov:${idx}` };
    if (p.connection === 'new') {
      return { ...place, mark: '+', markFg: tokens.brand, label: 'Add a connection…', desc: sanitizeDisplayText(p.displayName) };
    }
    const modelCount = p.modelCount && p.modelCount > 0 ? `${p.modelCount} ${p.modelCount === 1 ? 'model' : 'models'}` : undefined;
    const hold = holdOf(p);
    return {
      ...place,
      mark: p.configured ? '●' : '○',
      markFg: hold ? tokens.warning : p.configured ? tokens.success : tokens.textFaint,
      ...(p.connection
        ? { label: sanitizeDisplayText(p.connection.name), desc: sanitizeDisplayText(p.connection.address) }
        : { label: p.id, desc: p.displayName ?? p.id }),
      right: p.connection?.problem
        ? 'not used'
        : hold
          ? keyHoldLine(hold)
          : p.program
            ? ACCOUNT_STATE_LABELS[p.program.status.state]
            : p.subscriptionProvider
              ? (p.configured ? 'sub · on' : 'OAuth sub')
              : modelCount ?? (p.configured ? 'ready' : 'off'),
      rightFg: hold ? tokens.warning : p.configured ? tokens.success : hasOwnSignIn(p) ? tokens.brand : tokens.textFaint,
      muted: !p.configured && !hasOwnSignIn(p),
    };
  });
  if (rows.length === 0) {
    rows.push({ label: input.isNotLoaded ? NOT_LOADED : 'No providers match the active filter.', muted: true });
  }

  const hints: KitHint[] = input.mode === 'set-key'
    ? [['⏎', 'save key'], ['esc', 'cancel']]
    : input.mode === 'sign-in' && input.programSignIn
      ? programSignInHints(input.programSignIn)
      : input.mode === 'oauth-pending'
        ? (input.oauthInfo?.kind === 'device-code'
            ? [['ctrl+y', 'copy code'], ['esc', 'cancel']]
            : [['⏎', 'submit code/url'], ['ctrl+y', 'copy url'], ['esc', 'cancel']])
        : [
            ['↑↓', 'move'],
            ...(focused?.program && (!focused.program.method || isSignInElsewhere(focused.program.status))
              ? []
              : [['⏎', focused?.connection ? (focused.connection === 'new' ? 'add' : 'open') : focused && hasOwnSignIn(focused) ? 'sign in' : 'configure'] as const]),
            ['ctrl+o', 'models'],
            ...(focused?.connection || (focused?.program && !focused.program.status.canSignOut)
              ? []
              : [['ctrl+x', focused && !focused.program && !focused.subscriptionProvider ? 'remove key' : 'sign out'] as const]),
            ...(focused?.program?.status.email ? [['ctrl+e', 'email'] as const] : []),
            ['esc', 'close'],
          ];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Providers & Auth',
    sub: `${configuredCount} of ${providerCount} configured${input.refreshing ? ' · refreshing…' : ''}`,
    hints,
    height: fitModalPresetHeight(input.rows, 'workspace'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  searchRow(frame, frame.top, input.query, 'Search providers, subscriptions, or env keys', `${foundCount} ${foundCount === 1 ? 'provider' : 'providers'}`);
  if (frame.top + 2 <= frame.bottom) {
    drawTabs(
      frame.canvas,
      frame.l,
      frame.top + 2,
      [
        { id: 'pfilt:all', label: `all (${providerCount})`, active: input.filter === 'all' },
        { id: 'pfilt:subscriptions', label: `subscriptions (${subCount})`, active: input.filter === 'subscriptions' },
        { id: 'pfilt:configured', label: `ready (${configuredCount})`, active: input.filter === 'configured' },
        { id: 'pfilt:unconfigured', label: `off (${providerCount - configuredCount})`, active: input.filter === 'unconfigured' },
        { id: 'prefresh', label: input.refreshing ? '⟳ refreshing' : '↻ refresh', active: Boolean(input.refreshing) },
      ],
      frame.r,
    );
  }

  const bodyTop = frame.top + 4;
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  const keyTarget = input.setKeyTarget ?? focused;
  const buildSubmodeLines = (): InsetLine[] => {
    if (input.mode === 'set-key' && keyTarget) {
      const masked = input.keyDraft.length > 0 ? '•'.repeat(Math.min(28, input.keyDraft.length)) : '';
      return [
        { text: `Configure ${keyTarget.displayName ?? keyTarget.id} (${keyTarget.id})`, style: { fg: tokens.text, bold: true } },
        { text: `Enter ${keyTarget.apiKeyEnv ?? `${keyTarget.id.toUpperCase()}_API_KEY`}:`, style: { fg: tokens.brand, bold: true } },
        { text: `▏ ${masked}▌`, style: { fg: tokens.text } },
        { text: 'Stored encrypted in the local vault; Enter to save, Esc to cancel.', style: { fg: tokens.textFaint } },
      ];
    }
    if (input.mode === 'sign-in' && input.programSignIn) {
      return programSignInLines(input.programSignIn, input.codeDraft ?? '', tokens);
    }
    if (input.mode === 'oauth-pending' && input.oauthInfo) {
      const oi = input.oauthInfo;
      if (oi.kind === 'device-code') {
        return [
          { text: 'OAuth Device Sign-In (polling automatically…)', style: { fg: tokens.brand, bold: true } },
          ...(oi.verificationUri ? [{ text: `Open: ${oi.verificationUri}`, style: { fg: tokens.text } }] : []),
          ...(oi.userCode ? [{ text: `Code: ${oi.userCode}`, style: { fg: tokens.success, bold: true } }] : []),
          { text: 'Press Ctrl+Y to copy code · Esc to cancel.', style: { fg: tokens.textFaint } },
        ];
      }
      const urlDisplay = oi.authorizationUrl
        ? (oi.authorizationUrl.length > 84 ? `${oi.authorizationUrl.slice(0, 81)}…` : oi.authorizationUrl)
        : '';
      const rawCodeDraft = input.codeDraft ?? '';
      const maskedCode = rawCodeDraft.length > 0 ? '•'.repeat(Math.min(28, rawCodeDraft.length)) : '';
      return [
        { text: oi.localCallbackListening ? '● Browser sign-in open (listening on localhost:1455…)' : 'Open sign-in URL in browser, then paste callback URL/code:', style: { fg: tokens.brand, bold: true } },
        ...(urlDisplay ? [{ text: urlDisplay, style: { fg: tokens.textMuted } }] : []),
        { text: `Paste callback URL or code: ▏ ${maskedCode}▌`, style: { fg: tokens.text } },
        { text: 'Auto-completes on local browser redirect, or press Enter after paste. Ctrl+Y copies full URL.', style: { fg: tokens.textFaint } },
      ];
    }
    return [];
  };
  const submodeLines = buildSubmodeLines();
  if (bodyTop <= frame.bottom && twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.50);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(0, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      ...(input.statusNotice ? [noticeLine(input.statusNotice, tokens), { text: '' }] : []),
    ];
    if (submodeLines.length > 0) {
      if (focused && input.mode !== 'sign-in') {
        lines.push(
          { text: focused.displayName ?? focused.id, style: { fg: tokens.text, bold: true } },
          { text: `${focused.id}${focused.subscriptionProvider ? ' · OAuth subscription' : focused.protocol ? ` · ${focused.protocol}` : ''}`, style: { fg: tokens.brand } },
          { text: '' },
          providerStatusLine(focused, tokens),
          { text: '' },
        );
      }
      lines.push(...submodeLines);
    } else if (focused?.connection) {
      lines.push(...connectionLines(focused.connection, focused, tokens));
    } else if (focused?.program) {
      lines.push(...programAccountLines(focused.program, input.showsEmail ?? false, tokens));
      const previewModels = focused.defaultModels.slice(0, 3);
      if (previewModels.length > 0) {
        lines.push(
          { text: '' },
          { text: 'Featured models:', style: { fg: tokens.textMuted } },
          ...previewModels.map((model) => ({ text: `  ${model}`, style: { fg: tokens.textFaint } })),
        );
      }
    } else if (focused) {
      lines.push(
        { text: focused.displayName ?? focused.id, style: { fg: tokens.text, bold: true } },
        { text: `${focused.id}${focused.subscriptionProvider ? ' · OAuth subscription' : focused.protocol ? ` · ${focused.protocol}` : ''}`, style: { fg: tokens.brand } },
        { text: '' },
        providerStatusLine(focused, tokens),
      );
      if (focused.subscriptionProvider) {
        lines.push({
          text: focused.subscriptionProvider === 'openai-codex'
            ? 'Auth: OpenAI ChatGPT / Codex OAuth PKCE (browser sign-in)'
            : 'Auth: GitHub Copilot OAuth Device Flow',
          style: { fg: tokens.textMuted },
        });
      } else if (focused.apiKeyEnv) {
        lines.push({
          text: `Env key: ${focused.apiKeyEnv}${focused.altApiKeyEnv ? ` / ${focused.altApiKeyEnv}` : ''}`,
          style: { fg: tokens.textMuted },
        });
      } else if (focused.localOnly) {
        lines.push({ text: 'Auth: local loopback runtime (no API key required)', style: { fg: tokens.textMuted } });
      }
      const previewModels = (focused.defaultModels ?? []).slice(0, 3);
      if (previewModels.length > 0) {
        lines.push({ text: '' }, { text: 'Featured models:', style: { fg: tokens.textMuted } });
        for (const m of previewModels) {
          lines.push({ text: `  ${m}`, style: { fg: tokens.textFaint } });
        }
      }
      lines.push(
        { text: '' },
        {
          text: focused.subscriptionProvider
            ? (focused.configured
                ? 'Press Enter to re-authenticate, Ctrl+X to sign out, or Ctrl+O for models.'
                : 'Press Enter to start OAuth subscription sign-in.')
            : focused.localOnly
              ? 'Press Ctrl+R to probe local server, or Ctrl+O to browse models.'
              : 'Press Enter to set encrypted API key, Ctrl+X to remove, or Ctrl+O for models.',
          style: { fg: tokens.brand },
        },
      );
    } else {
      lines.push({ text: 'Select a provider or subscription to sign in or refresh live models.', style: { fg: tokens.textFaint } });
    }
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else if (bodyTop <= frame.bottom) {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      const notice = noticeLine(input.statusNotice, tokens);
      frame.canvas.put(frame.l, curTop, clipText(notice.text, innerW), notice.style);
      curTop += 1;
    }
    if (submodeLines.length > 0 && curTop <= frame.bottom) {
      const room = frame.bottom - curTop + 1;
      // The address of a sign-in page can take many rows.
      const promptH = input.mode === 'sign-in' ? room : Math.min(Math.max(4, submodeLines.length + 2), room);
      const p = inset(frame.canvas, frame.l, curTop, innerW, promptH);
      insetLines(frame.canvas, p, p.l, p.top, submodeLines);
      const afterPromptTop = curTop + promptH + 1;
      if (afterPromptTop <= frame.bottom) {
        const res = drawList(frame.canvas, { rows, top: afterPromptTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
      }
    } else {
      const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
      frame.hintRight = scrollCountText(res.above, res.below);
    }
  }
  return finishModal(frame);
}

/** An MCP server of a program's own settings that needs a sign-in, opened from the line that says so. */
export function buildProgramServerModal(input: {
  readonly server: ProgramServerRef;
  readonly known: ProgramServer | undefined;
  readonly choices: readonly ProgramServerAction[];
  readonly selectedIndex: number;
  readonly programSignIn?: ProgramSignInView | undefined;
  readonly codeDraft: string;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { programSignIn: view, choices } = input;
  const program = PROGRAM_NAMES[input.server.driverId];
  const frame = beginModal(input.cols, input.rows, {
    title: 'MCP Server',
    sub: sanitizeDisplayText(`${input.server.name} · ${program}`),
    hints: view ? programSignInHints(view) : [...(choices.length > 0 ? [['↑↓', 'move'], ['⏎', 'choose']] satisfies KitHint[] : []), ['esc', 'close']],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  const width = Math.max(1, frame.r - frame.l + 1);
  const room = frame.bottom - frame.top + 1;
  const lines: InsetLine[] = [
    ...(input.statusNotice ? [noticeLine(input.statusNotice, tokens)] : []),
    ...(view
      ? programSignInLines(view, input.codeDraft, tokens)
      : [{ text: programServerNote(input.known, program) ?? `${program} works without this server until you sign in.`, style: { fg: tokens.text } }]),
  ];
  const listHeight = view ? 0 : choices.length + 1;
  const p = inset(frame.canvas, frame.l, frame.top, width, Math.max(1, room - listHeight));
  insetLines(frame.canvas, p, p.l, p.top, lines);
  if (listHeight > 1) {
    const selected = Math.min(choices.length - 1, input.selectedIndex);
    const rows: KitRow[] = choices.map((choice, idx) => ({ label: choice.label, selected: idx === selected, hitId: `pserver:${idx}` }));
    drawList(frame.canvas, { rows, top: frame.bottom - choices.length + 1, bottom: frame.bottom, x0: frame.l, x1: frame.r });
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 16. Drivers & Harnesses Modal (`/drivers`, `/driver`)
// ---------------------------------------------------------------------------

export interface DriverModalEntry {
  readonly id: string;
  readonly displayName: string;
  readonly installed: boolean;
  readonly authenticated?: boolean | undefined;
  readonly signInUnknown?: boolean | undefined;
  readonly e2eTestingPaused?: boolean | undefined;
  readonly active?: boolean | undefined;
  readonly models?: readonly string[] | undefined;
  /** For a program GoodVibes can install and update. */
  readonly setup?: ProgramSetup | undefined;
}

/** The keys that install, update or remove a program now, with their names in the footer. */
export function driverSetupKeys(setup: ProgramSetup): ReadonlyArray<{
  readonly key: string;
  readonly label: string;
  readonly action: 'install' | 'update' | 'cancel' | 'removeCopy';
}> {
  if (setup.job?.status === 'running') return setup.job.canCancel ? [{ key: 'x', label: 'cancel', action: 'cancel' }] : [];
  const action = programSetupAction(setup);
  return [
    ...(action === 'install' ? [{ key: 'i', label: 'install', action } as const] : []),
    ...(action === 'update' ? [{ key: 'u', label: 'update', action } as const] : []),
    ...(setup.isOwnCopy ? [{ key: 'd', label: 'remove copy', action: 'removeCopy' } as const] : []),
  ];
}

/** Whether "Import conversations" can ask it; what is not installed has none. ACP agents are asked one by one. */
export const keepsConversations = ({ id, installed }: Pick<DriverModalEntry, 'id' | 'installed'>): boolean =>
  id === 'acp' || (installed && KEEPS_CONVERSATIONS.some((known) => known === id));

function driverSetupLines(setup: ProgramSetup, tokens: TuiThemeTokens): InsetLine[] {
  const { problem, job } = setup;
  const terminalCommand = updateForTerminal(setup);
  return [
    { text: programVersionLine(setup), style: { fg: setup.isBehind ? tokens.warning : tokens.textMuted } },
    ...(job ? [{ text: sanitizeDisplayText(job.message), style: { fg: job.status === 'failed' ? tokens.warning : tokens.brand } }] : []),
    ...(problem ? [{ text: sanitizeDisplayText(problem), style: { fg: tokens.warning } }] : []),
    ...(programSetupAction(setup) === 'install'
      ? [{ text: `Press i to run the model provider's own installer: ${setup.installCommand}`, style: { fg: tokens.textFaint } }]
      : []),
    ...(terminalCommand ? [{ text: `Update it in a terminal: ${sanitizeDisplayText(terminalCommand)}`, style: { fg: tokens.textFaint } }] : []),
  ];
}

export function buildDriversModal(input: {
  readonly drivers: readonly DriverModalEntry[];
  readonly selectedIndex: number;
  readonly statusNotice?: string | undefined;
  readonly isNotLoaded?: boolean | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.drivers.length > 0 ? Math.max(0, Math.min(input.drivers.length - 1, input.selectedIndex)) : 0;
  const focused = input.drivers[clamped];

  const rows: KitRow[] = input.drivers.map((d, idx) => ({
    mark: d.active ? '★' : d.installed ? '●' : '○',
    markFg: d.active ? tokens.brand : d.installed ? tokens.success : tokens.textFaint,
    label: d.displayName,
    desc: d.id,
    right: d.e2eTestingPaused ? 'paused' : d.active ? 'active' : d.authenticated ? 'auth' : d.installed ? 'ready' : 'missing',
    rightFg: d.e2eTestingPaused ? tokens.warning : d.active ? tokens.brand : d.installed ? tokens.success : tokens.textFaint,
    muted: !d.installed || Boolean(d.e2eTestingPaused),
    selected: idx === clamped,
    hitId: `drv:${idx}`,
  }));

  const frame = beginModal(input.cols, input.rows, {
    title: 'Agent Drivers & Harnesses',
    sub: `${input.drivers.filter((d) => d.installed).length} of ${input.drivers.length} installed`,
    hints: [
      ['↑↓', 'move'],
      ['⏎', 'switch driver'],
      ...(focused && focused.id !== 'native' ? [['a', 'accounts and settings'] satisfies KitHint] : []),
      ...(focused?.setup ? driverSetupKeys(focused.setup).map(({ key, label }): [string, string] => [key, label]) : []),
      ...(focused && keepsConversations(focused) ? [['o', 'import conversations'] as const] : []),
      ['esc', 'close'],
    ],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  const setupLines = focused?.setup ? driverSetupLines(focused.setup, tokens) : [];
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.54);
    const res = drawList(frame.canvas, { rows, top: frame.top, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, frame.top, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - frame.top + 1));
    const lines: InsetLine[] = [
      ...(input.statusNotice ? [noticeLine(input.statusNotice, tokens), { text: '' }] : []),
      ...(focused
        ? [
            { text: focused.displayName, style: { fg: tokens.text, bold: true } },
            { text: `ID: ${focused.id}`, style: { fg: tokens.brand } },
            { text: '' },
            { text: `Installed: ${focused.installed ? 'yes' : 'no'}`, style: { fg: focused.installed ? tokens.success : tokens.warning } },
            { text: `Authenticated: ${focused.authenticated ? 'yes' : focused.signInUnknown ? 'not known' : 'not detected'}`, style: { fg: focused.authenticated ? tokens.success : tokens.textMuted } },
            ...setupLines,
            ...(focused.active ? [{ text: 'Current active harness for this session.', style: { fg: tokens.brand } }] : []),
            ...(focused.e2eTestingPaused
              ? [{ text: '' }, { text: 'Paused: live Antigravity execution is disabled until Google clarifies Terms of Service.', style: { fg: tokens.warning } }]
              : [{ text: '' }, { text: 'Press Enter to switch this session to this harness.', style: { fg: tokens.textFaint } }]),
          ]
        : input.isNotLoaded ? [] : [{ text: 'No drivers registered.', style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = frame.top;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      const notice = noticeLine(input.statusNotice, tokens);
      frame.canvas.put(frame.l, curTop, clipText(notice.text, innerW), notice.style);
      curTop += 1;
    }
    // Two lines are enough for the version and what is being done about it.
    for (const line of setupLines.slice(0, 2)) {
      if (curTop >= frame.bottom) break;
      frame.canvas.put(frame.l, curTop, clipText(line.text, innerW), line.style ?? {});
      curTop += 1;
    }
    const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
    frame.hintRight = scrollCountText(res.above, res.below);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 17. Permissions, Rules & Exposure Modal (`/permissions`, `/rules`, `/exposure`)
// ---------------------------------------------------------------------------

export type PermissionsTab = 'rules' | 'never-run' | 'exposure';

export interface PermissionRuleEntry {
  readonly id: string;
  readonly toolName: string;
  readonly action: string;
  readonly scope: string;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly covers?: string | undefined;
}

export interface NeverRunEntry {
  readonly id: string;
  readonly pattern: string;
  readonly label?: string | undefined;
}

export interface ExposureEntry {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

export function buildPermissionsModal(input: {
  readonly tab: PermissionsTab;
  readonly permissionMode: string;
  readonly rules: readonly PermissionRuleEntry[];
  readonly neverRun: readonly NeverRunEntry[];
  readonly exposures: readonly ExposureEntry[];
  /** Why one of the three could not be loaded. */
  readonly problems?: Partial<Record<PermissionsTab, string | undefined>> | undefined;
  readonly selectedIndex: number;
  readonly addingNeverRun: boolean;
  readonly neverRunDraft: string;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const problem = input.problems?.[input.tab];
  const statusNotice = input.statusNotice ?? problem;
  const countOf = (tab: PermissionsTab, list: readonly unknown[]): string => (input.problems?.[tab] ? '' : ` (${list.length})`);
  const currentListLen =
    input.tab === 'rules'
      ? input.rules.length
      : input.tab === 'never-run'
        ? input.neverRun.length
        : input.exposures.length;
  const clamped = currentListLen > 0 ? Math.max(0, Math.min(currentListLen - 1, input.selectedIndex)) : 0;

  const rows: KitRow[] =
    input.tab === 'rules'
      ? input.rules.map((r, idx) => ({
          mark: r.action === 'allow' ? '●' : '✕',
          markFg: r.action === 'allow' ? tokens.success : tokens.error,
          label: r.toolName,
          desc: [r.scope, r.commandPrefix ?? r.pathPrefix ?? r.covers].filter(Boolean).join(' · '),
          right: r.action,
          rightFg: r.action === 'allow' ? tokens.success : tokens.error,
          selected: idx === clamped,
          hitId: `perm:${idx}`,
        }))
      : input.tab === 'never-run'
        ? input.neverRun.map((n, idx) => ({
            mark: '✕',
            markFg: tokens.error,
            label: n.pattern,
            desc: n.label,
            right: 'deny',
            rightFg: tokens.error,
            selected: idx === clamped,
            hitId: `perm:${idx}`,
          }))
        : input.exposures.map((e, idx) => ({
            mark: '!',
            markFg: tokens.warning,
            label: e.origin,
            desc: e.surface,
            right: safeIsoTime(e.at),
            selected: idx === clamped,
            hitId: `perm:${idx}`,
          }));

  if (rows.length === 0) {
    rows.push({
      label:
        problem
          ? NOT_LOADED
          : input.tab === 'rules'
            ? 'No remembered permission rules.'
            : input.tab === 'never-run'
              ? 'No hard-deny never-run patterns configured.'
              : 'Session has no untrusted external-content exposure.',
      muted: true,
    });
  }

  const hints: KitHint[] = input.addingNeverRun
    ? [['⏎', 'add pattern'], ['esc', 'cancel']]
    : input.tab === 'rules'
      ? [['tab', 'section'], ['↑↓', 'move'], ['d', 'revoke'], ['esc', 'close']]
      : input.tab === 'never-run'
        ? [['tab', 'section'], ['↑↓', 'move'], ['a', 'add'], ['d', 'remove'], ['esc', 'close']]
        : [['tab', 'section'], ['↑↓', 'move'], ['c', 'clear exposure'], ['esc', 'close']];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Permissions & Safety',
    sub: `mode: ${input.permissionMode}`,
    hints,
    height: fitModalPresetHeight(input.rows, 'tall'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  drawTabs(
    frame.canvas,
    frame.l,
    frame.top,
    [
      { id: 'ptab:rules', label: `Rules${countOf('rules', input.rules)}`, active: input.tab === 'rules' },
      { id: 'ptab:never-run', label: `Never-Run${countOf('never-run', input.neverRun)}`, active: input.tab === 'never-run' },
      { id: 'ptab:exposure', label: `Exposure${countOf('exposure', input.exposures)}`, active: input.tab === 'exposure' },
    ],
    frame.r,
  );

  const bodyTop = frame.top + 2;
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.56);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const lines: InsetLine[] = [
      ...(statusNotice ? [noticeLine(statusNotice, tokens), { text: '' }] : []),
    ];
    if (input.addingNeverRun) {
      lines.push(
        { text: 'Add Hard-Deny Pattern', style: { fg: tokens.brand, bold: true } },
        { text: 'Any matching command is unconditionally blocked across all autonomy levels.', style: { fg: tokens.textMuted } },
        { text: '' },
        { text: `▏ ${input.neverRunDraft}▌`, style: { fg: tokens.text } },
        { text: 'Press Enter to save, Esc to cancel.', style: { fg: tokens.textFaint } },
      );
    } else if (input.tab === 'rules') {
      const r = input.rules[clamped];
      if (r) {
        lines.push(
          { text: r.toolName, style: { fg: tokens.text, bold: true } },
          { text: `Action: ${r.action} · Scope: ${r.scope}`, style: { fg: r.action === 'allow' ? tokens.success : tokens.error } },
          { text: `Rule ID: ${r.id}`, style: { fg: tokens.textFaint } },
          { text: '' },
          { text: 'Press d to revoke this remembered rule.', style: { fg: tokens.textFaint } },
        );
      } else {
        lines.push({ text: 'Remembered allow/deny decisions appear here.', style: { fg: tokens.textFaint } });
      }
    } else if (input.tab === 'never-run') {
      const n = input.neverRun[clamped];
      if (n) {
        lines.push(
          { text: n.pattern, style: { fg: tokens.error, bold: true } },
          ...(n.label ? [{ text: n.label, style: { fg: tokens.textMuted } }] : []),
          { text: `ID: ${n.id}`, style: { fg: tokens.textFaint } },
          { text: '' },
          { text: 'Press a to add a new pattern, or d to remove.', style: { fg: tokens.textFaint } },
        );
      } else {
        lines.push(
          { text: 'Hard-deny patterns block matching shell commands even in max/YOLO autonomy.', style: { fg: tokens.textMuted } },
          { text: '' },
          { text: 'Press a to add a never-run pattern.', style: { fg: tokens.brand } },
        );
      }
    } else {
      const e = input.exposures[clamped];
      if (e) {
        lines.push(
          { text: e.origin, style: { fg: tokens.warning, bold: true } },
          { text: `Surface: ${e.surface}`, style: { fg: tokens.textMuted } },
          { text: `Recorded: ${safeIsoTimestamp(e.at)}`, style: { fg: tokens.textFaint } },
          { text: '' },
          { text: 'Press c to explicitly clear session exposure.', style: { fg: tokens.brand } },
        );
      } else if (!problem) {
        lines.push({ text: 'Clean session — no untrusted external content has been ingested.', style: { fg: tokens.success } });
      }
    }
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (statusNotice && curTop <= frame.bottom) {
      const notice = noticeLine(statusNotice, tokens);
      frame.canvas.put(frame.l, curTop, clipText(notice.text, innerW), notice.style);
      curTop += 1;
    }
    if (input.addingNeverRun && curTop <= frame.bottom) {
      const promptLines: InsetLine[] = [
        { text: 'Add Hard-Deny Pattern', style: { fg: tokens.brand, bold: true } },
        { text: `▏ ${input.neverRunDraft}▌`, style: { fg: tokens.text } },
        { text: 'Press Enter to save, Esc to cancel.', style: { fg: tokens.textFaint } },
      ];
      const promptH = Math.min(5, frame.bottom - curTop + 1);
      const p = inset(frame.canvas, frame.l, curTop, innerW, promptH);
      insetLines(frame.canvas, p, p.l, p.top, promptLines);
      const afterTop = curTop + promptH + 1;
      if (afterTop <= frame.bottom) {
        const res = drawList(frame.canvas, { rows, top: afterTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
      }
    } else {
      const res = drawList(frame.canvas, { rows, top: curTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
      frame.hintRight = scrollCountText(res.above, res.below);
    }
  }
  return finishModal(frame);
}
