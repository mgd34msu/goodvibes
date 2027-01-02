import { basename } from 'node:path';
import { programState, rankProviders, ruleLine, setupJobLine, type KnownPlaces, type SavedRule } from '@goodvibes/client-runtime';
import {
  accountStateLabel,
  CONNECTION_FORMAT_NAMES,
  connectionKeyLine,
  connectionStateLine,
  DATE_LANGUAGE,
  getAutonomyLevelSpec,
  isMcpServerConnected,
  isMcpServerLeaving,
  KEEPS_CONVERSATIONS,
  keyHoldLine,
  keyHoldReason,
  keyInEnvironmentNote,
  keyPlaceLine,
  mcpLeftOutToolsLine,
  mcpServerNeedLabel,
  mcpServerNextLine,
  mcpServerSignInLine,
  mcpServerStateLabel,
  offersSignIn,
  onlyMissing,
  PROGRAM_NAMES,
  programAccountLine,
  programServerNote,
  programSetupAction,
  programVersionLine,
  providerKeyLine,
  providerSettingLine,
  SIGN_IN_ELSEWHERE,
  signInElsewhere,
  toolCountText,
  updateForTerminal,
  type AutonomyLevel,
  type Connection,
  type KeyHold,
  type KeyPlace,
  type McpServerStanding,
  type McpServerVariable,
  type ProgramAccountStatus,
  type ProgramRef,
  type ProgramServer,
  type ProgramServerRef,
  type ProgramSetup,
  type ProgramSignIn,
  type ProviderAccess,
  type ProviderSetting,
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
  drawNarrowList,
  drawPills,
  drawTabs,
  finishModal,
  firstLines,
  fitModalPresetHeight,
  inset,
  INSET_PAD_X,
  insetLines,
  resolveKitTokens,
  scrollCountText,
  searchRow,
  wrapLines,
  type InsetLine,
  type KitHint,
  type KitRow,
} from '../surface-kit.ts';
import {
  canRemoveMcpField, isMcpSecret, isRemovedMcpField, MCP_KINDS, mcpFieldText, mcpFormFields, mcpTargetLabel, type McpForm,
} from '../mcp-form.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';
import { dayOrTime } from './mail.ts';
import { failedNotice, NOT_LOADED, noticeLine, putNarrowNotice } from './notice.ts';

// ---------------------------------------------------------------------------
// 5. Two-Column MCP Workspace Modal
// ---------------------------------------------------------------------------

export interface McpWorkspaceServerEntry extends McpServerStanding {
  readonly id: string;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly scope: 'project' | 'global';
  /** Folder of the project it is for, when that is not the project of the open session. */
  readonly otherProject?: string | undefined;
  readonly status: 'connected' | 'reconnecting' | 'offline';
  readonly toolCount: number;
  readonly target: string;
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
  /** The connection can only look at them. */
  readonly isLimited?: boolean | undefined;
  readonly mode: 'browse' | 'form' | 'sign-in';
  readonly servers: readonly McpWorkspaceServerEntry[];
  /** Why they could not be read the last time. */
  readonly problem?: string | undefined;
  readonly query: string;
  readonly selectedIndex: number;
  readonly confirmRemoveId?: string | undefined;
  readonly statusNotice?: string | undefined;
  readonly programSignIn?: ProgramSignInView | undefined;
  readonly codeDraft?: string | undefined;
  readonly form?: McpForm & { readonly editingId?: string | undefined; readonly removedText?: string | undefined; readonly focusedField: number } | undefined;
  /** Where the cursor stands in what is being typed. */
  readonly cursor?: number | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  if (input.mode === 'form' && input.form) {
    const f = input.form;
    const said = input.statusNotice ?? f.removedText;
    const notice = said ? noticeLine(said, tokens) : undefined;
    const fields = mcpFormFields(f);
    const current = fields[f.focusedField];
    const frame = beginModal(input.cols, input.rows, {
      title: 'MCP Servers',
      crumbs: [f.editingId ? `Edit ${f.editingId}` : 'Add Server'],
      hints: [
        ['tab', 'next field'],
        ...(typeof current === 'number' ? [['←→', isMcpSecret(f, current) ? 'show value' : 'make secret']] satisfies KitHint[]
          : current === 'scope' || current === 'transport' ? [['←→', 'other value']] satisfies KitHint[] : []),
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
    const typedOrShown = (text: string, whenEmpty: string, isSelected: boolean): Pick<KitRow, 'typed' | 'right'> => {
      if (text === '') return { right: isSelected ? `${whenEmpty}▏` : whenEmpty };
      return isSelected ? { typed: { text, cursor: input.cursor ?? text.length } } : { right: clipText(sanitizeModalInput(text), maxValW) };
    };
    const rows: KitRow[] = fields.map((field, at) => {
      const selected = at === f.focusedField;
      const place = { selected, hitId: `mcp-field:${at}` };
      if (field === 'scope') return { label: 'Used in', right: `◀ ${mcpProjectText(f)} ▶`, ...place };
      if (field === 'transport') return { label: 'Kind', right: `◀ ${MCP_KINDS[f.transport]} ▶`, ...place };
      const { label, text, whenEmpty } = mcpFieldText(f, field);
      return { label: sanitizeModalInput(label), ...typedOrShown(text, whenEmpty, selected), ...place };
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
        firstLines(notice.text, innerW, frame.bottom - formBottom)
          .forEach((line, at) => frame.canvas.put(frame.l, formBottom + 1 + at, line, notice.style));
      }
    }
    return finishModal(frame);
  }
  if (input.mode === 'sign-in' && input.programSignIn) {
    const frame = beginModal(input.cols, input.rows, {
      title: 'MCP Servers',
      hints: programSignInHints(input.programSignIn),
      height: fitModalPresetHeight(input.rows, 'standard'),
      center: true,
      tokens,
      isLight: input.isLight,
    });
    const p = inset(frame.canvas, frame.l, frame.top, Math.max(1, frame.r - frame.l + 1), Math.max(1, frame.bottom - frame.top + 1));
    insetLines(frame.canvas, p, p.l, p.top, [
      ...(input.statusNotice ? [noticeLine(input.statusNotice, tokens)] : []),
      ...programSignInLines(input.programSignIn, input.codeDraft ?? '', input.cursor, tokens),
    ]);
    return finishModal(frame);
  }

  const filtered = filterMcpServers(input.servers, input.query);
  const clamped = filtered.length > 0 ? Math.max(0, Math.min(filtered.length - 1, input.selectedIndex)) : 0;
  const focused = filtered[clamped];
  const signInLine = focused && mcpServerSignInLine(focused);
  const isForSignIn = focused !== undefined && offersSignIn(focused);
  const isForKey = focused?.needsKey !== undefined;
  const isElsewhere = focused !== undefined && signInElsewhere(focused) !== undefined;
  const isFocusedConnected = focused !== undefined && isMcpServerConnected(focused);
  const isFocusedStarting = focused?.isStarting === true && !isFocusedConnected;
  const isLeaving = focused !== undefined && isMcpServerLeaving(focused);
  /** Its last start failed, and nothing is wanted of the user. */
  const isDown = focused !== undefined && !isFocusedConnected && !isFocusedStarting && !isLeaving && !isForSignIn && !isForKey;
  const whatToPress = isElsewhere ? CANCEL_ELSEWHERE : isForSignIn
    ?`Press Enter to sign in${isForKey ? ', or Ctrl+E to give it a key' : ''}.`
    : isForKey ? `Press Enter to give it ${focused?.needsKey === 'refused' ? 'another' : 'a'} key.` : 'Press Ctrl+X to sign out.';
  const next = focused && mcpServerNextLine(focused);
  const nextLine = next && sanitizeModalInput(next);
  const leftOutLine = mcpLeftOutToolsLine(focused?.leftOutTools);
  const lastError = isFocusedStarting ? undefined : focused?.lastError;
  const frame = beginModal(input.cols, input.rows, {
    title: 'MCP Servers',
    hints: input.isLimited ? [['↑↓', 'move'], ['ctrl+r', 'reload'], ['esc', 'close']] : [
      ...(isElsewhere
        ? [['⏎', 'cancel sign-in']] satisfies KitHint[]
        : isFocusedStarting || isLeaving
          ? []
          : [['⏎', isForSignIn ? 'sign in' : isForKey ? 'key' : isDown ? 'try again' : 'reconnect']] satisfies KitHint[]),
      ...(signInLine && !isForSignIn && !isForKey ? [['ctrl+x', 'sign out']] satisfies KitHint[] : []),
      ...(input.servers.some((s) => s.changedTools) ? [['ctrl+t', 'use changed tools']] satisfies KitHint[] : []),
      ['ctrl+n', 'add'],
      ...(isLeaving ? [] : [['ctrl+e', isForSignIn && isForKey ? 'key' : 'edit'], ['ctrl+d', 'remove']] satisfies KitHint[]),
      ['ctrl+o', 'import'], ['ctrl+r', 'reload'], ['esc', 'close'],
    ],
    height: fitModalPresetHeight(input.rows, 'standard'),
    center: true,
    tokens,
    isLight: input.isLight,
  });
  searchRow(frame, frame.top, input.query, 'Search by name, command or address', `${filtered.length} server${filtered.length === 1 ? '' : 's'}`);

  const bodyTop = frame.top + 2;
  const markOf = (s: McpWorkspaceServerEntry): { readonly mark: string; readonly markFg: TuiThemeTokens['text'] } => {
    if (mcpServerNeedLabel(s) !== undefined) return { mark: '◐', markFg: tokens.warning };
    if (isMcpServerConnected(s)) return { mark: '●', markFg: tokens.success };
    return s.isStarting || s.nextRetryAt !== undefined || isMcpServerLeaving(s) ? { mark: '◐', markFg: tokens.warning } : { mark: '✕', markFg: tokens.error };
  };
  const nothing = input.servers.length > 0
    ? `Nothing matches "${sanitizeModalInput(input.query)}".`
    : input.problem ? 'Press Ctrl+R to read them again.' : `None is added yet.${input.isLimited ? '' : ' Press Ctrl+N to add one, or Ctrl+O to add those in .mcp.json.'}`;
  const notices = [...(input.problem ? [failedNotice(input.problem)] : []), ...(input.statusNotice ? [input.statusNotice] : [])];
  const rows: KitRow[] = filtered.length === 0
    ? [{ label: nothing, muted: true }]
    : filtered.map((s, idx) => {
        const isUsable = isMcpServerConnected(s) && mcpServerNeedLabel(s) === undefined;
        return {
          ...markOf(s),
          label: s.id,
          desc: `${s.transport === 'stdio' ? 'program' : 'address'} · ${mcpProjectText(s)}`,
          right: !isUsable
            ? mcpServerStateLabel(s)
            : `${toolCountText(s.toolCount)}${s.changedTools?.length ? `, ${s.changedTools.length} new` : ''}`,
          selected: idx === clamped,
          danger: input.confirmRemoveId === s.id,
          hitId: `mcp:${idx}`,
          of: `${mcpProjectText(s)} ${s.id}`,
        };
      });
  const signInFg = focused?.signIn?.state === 'failed' ? tokens.error : isForSignIn || isForKey ? tokens.warning : tokens.success;

  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  if (twoCol) {
    const listX1 = frame.l + Math.floor((frame.r - frame.l + 1) * 0.54);
    const res = drawList(frame.canvas, { rows, top: bodyTop, bottom: frame.bottom, x0: frame.l, x1: listX1 });
    frame.hintRight = scrollCountText(res.above, res.below);
    const p = inset(frame.canvas, listX1 + 3, bodyTop, frame.r - (listX1 + 3) + 1, Math.max(3, frame.bottom - bodyTop + 1));
    const noticeLines: InsetLine[] = notices.flatMap((notice) => [noticeLine(notice, tokens), { text: '' }]);
    const confirmLines: InsetLine[] = focused && input.confirmRemoveId === focused.id
      ? [{ text: `⚠ Remove "${focused.id}"? Press y or Enter to confirm, or n / Esc to cancel.`, style: { fg: tokens.error, bold: true } }, { text: '' }]
      : [];
    const lines: InsetLine[] = [
      ...confirmLines,
      ...noticeLines,
      ...(focused
        ? [
            { text: focused.id, style: { fg: tokens.text, bold: true } },
            { text: `${mcpServerStateLabel(focused)} · ${MCP_KINDS[focused.transport]}`, style: { fg: markOf(focused).markFg } },
            ...(signInLine
              ? [
                  { text: '' },
                  { text: sanitizeModalInput(signInLine), style: { fg: signInFg } },
                  ...(input.isLimited ? [] : [{ text: whatToPress, style: { fg: tokens.textFaint } }]),
                ]
              : []),
            ...(nextLine && !isDown ? [{ text: '' }, { text: nextLine, style: { fg: tokens.brand } }] : []),
            ...(lastError
              ? [
                  { text: '' },
                  { text: `Error: ${redactLocalText(lastError)}`, style: { fg: tokens.error } },
                ]
              : []),
            ...(isDown
              ? [{ text: [nextLine, !input.isLimited && 'Press Enter to try again now, or Ctrl+D to remove it.'].filter(Boolean).join(' '), style: { fg: tokens.textFaint } }]
              : []),
            { text: '' },
            { text: `Used in: ${focused.otherProject ? sanitizeModalInput(focused.otherProject) : mcpProjectText(focused)}`, style: { fg: tokens.textMuted } },
            { text: `${mcpTargetLabel(focused.transport)}: ${redactLocalText(focused.target)}`, style: { fg: tokens.textMuted } },
            { text: `Tools: ${focused.toolCount}`, style: { fg: tokens.textMuted } },
            ...(leftOutLine ? [{ text: sanitizeModalInput(leftOutLine), style: { fg: tokens.textMuted } }] : []),
            ...(focused.key && !isForKey ? [{ text: `Key: saved, sent in ${sanitizeModalInput(focused.key.header ?? 'Authorization')}`, style: { fg: tokens.textMuted } }] : []),
            ...(focused.variables ? [{ text: `Variables: ${focused.variables.map(({ name }) => sanitizeModalInput(name)).join(', ')}`, style: { fg: tokens.textMuted } }] : []),
            ...(focused.changedTools
              ? [
                  { text: '' },
                  {
                    text: focused.changedTools.length > 0
                      ? `New or changed tools, not used yet: ${focused.changedTools.join(', ')}`
                      : 'Its tools changed.',
                    style: { fg: tokens.warning },
                  },
                  ...(input.isLimited ? [] : [{ text: 'Press Ctrl+T to use them.', style: { fg: tokens.textFaint } }]),
                ]
              : []),
          ]
        : [{ text: 'An MCP server gives the agent more tools.', style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    const say = ({ text, style }: InsetLine): void => {
      // Two rows stay for the list.
      const room = Math.max(1, frame.bottom - curTop - 1);
      for (const line of firstLines(text, innerW, room)) {
        if (curTop > frame.bottom) break;
        frame.canvas.put(frame.l, curTop, line, style);
        curTop += 1;
      }
    };
    if (input.confirmRemoveId) {
      say({ text: `⚠ Remove "${input.confirmRemoveId}"? Press y/Enter to confirm, n/Esc to cancel.`, style: { fg: tokens.error, bold: true } });
    }
    for (const notice of notices) say(noticeLine(notice, tokens));
    if (focused && signInLine) say({ text: sanitizeModalInput(`${focused.id}: ${signInLine}`), style: { fg: signInFg } });
    if (focused && nextLine) say({ text: `${focused.id}: ${nextLine}`, style: { fg: tokens.brand } });
    if (focused && leftOutLine) say({ text: sanitizeModalInput(`${focused.id}: ${leftOutLine}`), style: { fg: tokens.textMuted } });
    if (focused && lastError) say({ text: sanitizeModalInput(`✕ ${focused.id}: ${redactLocalText(lastError)}`), style: { fg: tokens.error } });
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
  /** What it needs beside its key. */
  readonly settings?: readonly ProviderSetting[] | undefined;
  readonly access?: ProviderAccess | undefined;
  /** Where its key is. */
  readonly keyPlace?: KeyPlace | undefined;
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

const CANCEL_ELSEWHERE = 'Press Enter to cancel it.';
const FOR_ITS_MODELS = 'Press Ctrl+O for its models.';

function programAccountLines({ status, method }: ProgramAccountEntry, showsEmail: boolean, isLimited: boolean, tokens: TuiThemeTokens): InsetLine[] {
  const isSignedIn = status.state === 'signed-in';
  const said = (text: string): string => sanitizeDisplayText(text);
  const isElsewhere = signInElsewhere(status) !== undefined;
  const offersSignInHere = method !== undefined && !isElsewhere && !isLimited;
  return [
    { text: said(method ? `${status.name} (${method.label})` : status.name), style: { fg: tokens.text, bold: true } },
    { text: said(programAccountLine(status)), style: { fg: isSignedIn ? tokens.success : tokens.warning } },
    ...(status.email ? [{ text: showsEmail ? said(status.email) : 'Ctrl+E shows the email.', style: { fg: tokens.textMuted } }] : []),
    ...(method?.description ? [{ text: said(method.description), style: { fg: tokens.textMuted } }] : []),
    { text: '' },
    ...(isElsewhere && !isLimited ? [{ text: CANCEL_ELSEWHERE, style: { fg: tokens.brand } }] : []),
    ...(offersSignInHere ? [{ text: `Press Enter to sign in${isSignedIn ? ' with another account' : ''}.`, style: { fg: tokens.brand } }] : []),
    ...(offersSignInHere ? [{ text: 'Running conversations of this account end then. They go on with your next message.', style: { fg: tokens.textFaint } }] : []),
    ...(status.canSignOut && !isLimited ? [{ text: 'Ctrl+X signs out.', style: { fg: tokens.textFaint } }] : []),
    ...(status.leftOutServers?.length
      ? [{ text: said(`MCP servers not used in GoodVibes: ${status.leftOutServers.join(', ')}.${isLimited ? '' : ' Ctrl+S uses them again.'}`), style: { fg: tokens.textMuted } }]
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
    return { text: `● ${entry.subscriptionProvider ? 'Sign-in' : 'Key'}: ${keyHoldLine(hold)}`, style: { fg: tokens.warning } };
  }
  return {
    text: entry.subscriptionProvider
      ? (entry.configured ? '● Signed in' : '○ Not signed in')
      : entry.configured ? '● Ready' : `○ ${entry.localOnly ? 'Not running' : onlyMissing(entry) ?? 'No key yet'}`,
    style: { fg: entry.configured ? tokens.success : tokens.warning },
  };
}

function holdReasonLines(entry: ProviderModalEntry, tokens: TuiThemeTokens): InsetLine[] {
  const hold = holdOf(entry);
  const reason = hold && keyHoldReason(hold);
  return reason ? [{ text: sanitizeDisplayText(reason), style: { fg: tokens.textMuted } }] : [];
}

function connectionLines(connection: Connection | 'new', entry: ProviderModalEntry, isLimited: boolean, tokens: TuiThemeTokens): InsetLine[] {
  if (connection === 'new') {
    return [
      { text: 'Connections', style: { fg: tokens.text, bold: true } },
      { text: 'Proxies and model servers of your own: on this computer, in your network or on the internet. Their models are in the model picker.', style: { fg: tokens.textMuted } },
      { text: '' },
      { text: 'Press Enter to add one.', style: { fg: tokens.brand } },
    ];
  }
  const said = (text: string): string => sanitizeDisplayText(text);
  const state = connectionStateLine(connection);
  return [
    { text: said(connection.name), style: { fg: tokens.text, bold: true } },
    { text: said(connection.address), style: { fg: tokens.brand } },
    { text: said(`${CONNECTION_FORMAT_NAMES[connection.format]} · ${connectionKeyLine(connection)}`), style: { fg: entry.configured && !connection.hold ? tokens.textMuted : tokens.warning } },
    ...(connection.problem ? [{ text: said(`Not used: ${connection.problem}`), style: { fg: tokens.warning } }] : []),
    ...(state ? [{ text: said(state.text), style: { fg: state.isProblem ? tokens.warning : tokens.textMuted } }] : []),
    { text: '' },
    ...(!isLimited
      ? [{ text: `Press Enter to test, change or remove it${entry.configured ? ', or Ctrl+O for its models' : ''}.`, style: { fg: tokens.brand } }]
      : entry.configured ? [{ text: FOR_ITS_MODELS, style: { fg: tokens.brand } }] : []),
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
      return [['⏎', 'next'], ...(step.toCopy ? [['ctrl+y', `copy ${step.toCopy.what}`] as const] : []), ['esc', 'cancel']];
    default:
      return [['esc', 'cancel']];
  }
}

/** What is typed, with a dot for each letter. */
const typedHidden = (typed: string, cursor = typed.length): InsetLine['typed'] => ({ text: '•'.repeat(typed.length), cursor });

function programSignInLines(view: ProgramSignInView, typed: string, cursor: number | undefined, tokens: TuiThemeTokens): InsetLine[] {
  const { name, signIn } = view;
  const { step } = signIn;
  const field = fieldToFill(view);
  const lines: InsetLine[] = [
    { text: sanitizeDisplayText(`Signing in to ${name}`), style: { fg: tokens.text, bold: true } },
    { text: sanitizeDisplayText(signIn.message ?? 'Starting the sign-in…'), style: { fg: tokens.brand } },
  ];
  if (step?.kind === 'page') {
    if (step.bringsBack) {
      lines.push({
        text: `${step.bringsBack === 'code' ? 'Code from the page' : 'Address the browser ended on'}:`,
        typed: typedHidden(typed, cursor),
        style: { fg: tokens.text },
      });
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
      {
        text: `${label}${field.isOptional ? ' (optional)' : ''}:`,
        typed: field.isSecret ? typedHidden(typed, cursor) : { text: typed, cursor: cursor ?? typed.length },
        style: { fg: tokens.text },
      },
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
  /** Where the cursor stands in the key or the code. */
  readonly cursor?: number | undefined;
  readonly oauthInfo?: ProviderOAuthModalState | undefined;
  readonly programSignIn?: ProgramSignInView | undefined;
  readonly showsEmail?: boolean | undefined;
  readonly refreshing?: boolean | undefined;
  readonly statusNotice?: string | undefined;
  readonly isNotLoaded?: boolean | undefined;
  /** Keys and sign-ins are not for this connection. */
  readonly isLimited?: boolean | undefined;
  readonly mayLoadAgain?: boolean | undefined;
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
            ? accountStateLabel(p.program.status)
            : p.subscriptionProvider
              ? (p.configured ? 'signed in' : 'not signed in')
              : p.connection?.check === 'running'
                ? 'checking…'
                : onlyMissing(p) ?? modelCount ?? (p.connection?.check ? 'no models' : p.configured ? 'ready' : 'off'),
      rightFg: hold ? tokens.warning : p.configured ? tokens.success : hasOwnSignIn(p) ? tokens.brand : tokens.textFaint,
      muted: !p.configured && !hasOwnSignIn(p),
    };
  });
  if (rows.length === 0) {
    rows.push({ label: input.isNotLoaded ? NOT_LOADED : 'No provider here.', muted: true });
  }

  const enterDoes = input.isLimited ? undefined : focused?.program
    ? signInElsewhere(focused.program.status) ? 'cancel sign-in' : focused.program.method && 'sign in'
    : focused?.connection
      ? (focused.connection === 'new' ? 'add' : 'open')
      : focused && hasOwnSignIn(focused) ? 'sign in' : focused?.settings ? 'set it up' : 'enter a key';
  const hints: KitHint[] = input.mode === 'set-key'
    ? [['⏎', 'save key'], ['esc', 'cancel']]
    : input.mode === 'sign-in' && input.programSignIn
      ? programSignInHints(input.programSignIn)
      : input.mode === 'oauth-pending'
        ? (input.oauthInfo?.kind === 'device-code'
            ? [['ctrl+y', 'copy code'], ['esc', 'cancel']]
            : [['⏎', 'send'], ['ctrl+y', 'copy link'], ['esc', 'cancel']])
        : [
            ['↑↓', 'move'],
            ...(enterDoes === undefined ? [] : [['⏎', enterDoes] as const]),
            ['ctrl+o', 'models'],
            ...(input.isLimited || focused?.connection || (focused?.program && !focused.program.status.canSignOut)
              ? []
              : [['ctrl+x', focused && !focused.program && !focused.subscriptionProvider ? 'remove key' : 'sign out'] as const]),
            ...(focused?.program?.status.email ? [['ctrl+e', 'email'] as const] : []),
            ['esc', 'close'],
          ];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Providers',
    sub: `${configuredCount} of ${providerCount} ready${input.refreshing ? ' · loading…' : ''}`,
    hints,
    height: fitModalPresetHeight(input.rows, 'workspace'),
    center: true,
    tokens,
    isLight: input.isLight,
  });

  searchRow(frame, frame.top, input.query, 'Search providers', `${foundCount} ${foundCount === 1 ? 'provider' : 'providers'}`);
  const bodyTop = 1 + drawPills(frame.canvas, frame.top + 2, frame.l, frame.r, [[
    { id: 'pfilt:all', label: `all (${providerCount})`, active: input.filter === 'all' },
    { id: 'pfilt:subscriptions', label: `subscriptions (${subCount})`, active: input.filter === 'subscriptions' },
    { id: 'pfilt:configured', label: `ready (${configuredCount})`, active: input.filter === 'configured' },
    { id: 'pfilt:unconfigured', label: `not ready (${providerCount - configuredCount})`, active: input.filter === 'unconfigured' },
    ...(input.mayLoadAgain === false ? [] : [{ id: 'prefresh', label: input.refreshing ? '⟳ loading' : '↻ load again', active: Boolean(input.refreshing) }]),
  ]]);
  const twoCol = !frame.canvas.compact && (frame.r - frame.l + 1) >= 72;
  const keyTarget = input.setKeyTarget ?? focused;
  const buildSubmodeLines = (): InsetLine[] => {
    if (input.mode === 'set-key' && keyTarget) {
      const keyPlace = input.providers.find(({ id }) => id === keyTarget.id)?.keyPlace;
      return [
        { text: `Key for ${keyTarget.displayName ?? keyTarget.id}`, style: { fg: tokens.text, bold: true } },
        { text: '', typed: typedHidden(input.keyDraft, input.cursor), style: { fg: tokens.text } },
        { text: 'It is kept encrypted on this computer.', style: { fg: tokens.textFaint } },
        ...(keyPlace?.isVariable ? [{ text: providerKeyLine({ keyPlace }, keyTarget.apiKeyEnv ?? ''), style: { fg: tokens.warning } }] : []),
      ];
    }
    if (input.mode === 'sign-in' && input.programSignIn) {
      return programSignInLines(input.programSignIn, input.codeDraft ?? '', input.cursor, tokens);
    }
    if (input.mode === 'oauth-pending' && input.oauthInfo) {
      const oi = input.oauthInfo;
      if (oi.kind === 'device-code') {
        return [
          { text: 'Open this page and enter the code there. This window notices when you are done.', style: { fg: tokens.brand, bold: true } },
          ...(oi.verificationUri ? [{ text: `Page: ${oi.verificationUri}`, style: { fg: tokens.text } }] : []),
          ...(oi.userCode ? [{ text: `Code: ${oi.userCode}`, style: { fg: tokens.success, bold: true } }] : []),
        ];
      }
      return [
        { text: 'Sign in on the page that opened in your browser.', style: { fg: tokens.brand, bold: true } },
        { text: 'Address or code:', typed: typedHidden(input.codeDraft ?? '', input.cursor), style: { fg: tokens.text } },
        {
          text: oi.localCallbackListening
            ? 'This window notices when you are done. If it does not, paste the address the browser ended on, and press Enter.'
            : 'Then paste the address the browser ended on, and press Enter.',
          style: { fg: tokens.textFaint },
        },
        ...(oi.authorizationUrl ? [{ text: sanitizeDisplayText(oi.authorizationUrl), style: { fg: tokens.textMuted } }] : []),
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
          { text: focused.id, style: { fg: tokens.brand } },
          { text: '' },
          providerStatusLine(focused, tokens),
          { text: '' },
        );
      }
      lines.push(...submodeLines);
    } else if (focused?.connection) {
      lines.push(...connectionLines(focused.connection, focused, input.isLimited === true, tokens));
    } else if (focused?.program) {
      lines.push(...programAccountLines(focused.program, input.showsEmail ?? false, input.isLimited === true, tokens));
      const previewModels = focused.defaultModels.slice(0, 3);
      if (previewModels.length > 0) {
        lines.push(
          { text: '' },
          { text: 'Some of its models:', style: { fg: tokens.textMuted } },
          ...previewModels.map((model) => ({ text: `  ${model}`, style: { fg: tokens.textFaint } })),
        );
      }
    } else if (focused) {
      lines.push(
        { text: focused.displayName ?? focused.id, style: { fg: tokens.text, bold: true } },
        { text: focused.id, style: { fg: tokens.brand } },
        { text: '' },
        providerStatusLine(focused, tokens),
        ...holdReasonLines(focused, tokens),
      );
      if (focused.subscriptionProvider) {
        lines.push({
          text: focused.subscriptionProvider === 'openai-codex'
            ? 'You sign in with your ChatGPT account in a browser.'
            : 'You sign in with your GitHub account: with a code that you enter on a page of GitHub.',
          style: { fg: tokens.textMuted },
        }, ...(focused.keyPlace?.isVariable ? [{ text: keyInEnvironmentNote(focused.keyPlace.name), style: { fg: tokens.textMuted } }] : []));
      } else if (focused.apiKeyEnv) {
        lines.push({
          text: focused.keyPlace
            ? `Key: ${keyPlaceLine(focused.keyPlace)}.`
            : `The key can also be in the variable ${focused.apiKeyEnv}${focused.altApiKeyEnv ? ` or ${focused.altApiKeyEnv}` : ''}.`,
          style: { fg: tokens.textMuted },
        }, ...(focused.settings ?? []).map((setting) => ({
          text: sanitizeDisplayText(`${setting.label}: ${providerSettingLine(setting)}`),
          style: { fg: setting.value === undefined || setting.problem ? tokens.warning : tokens.textMuted },
        })));
      } else if (focused.localOnly) {
        lines.push({ text: 'It runs on this computer and needs no key.', style: { fg: tokens.textMuted } });
      }
      const previewModels = (focused.defaultModels ?? []).slice(0, 3);
      if (previewModels.length > 0) {
        lines.push({ text: '' }, { text: 'Some of its models:', style: { fg: tokens.textMuted } });
        for (const m of previewModels) {
          lines.push({ text: `  ${m}`, style: { fg: tokens.textFaint } });
        }
      }
      lines.push(
        { text: '' },
        {
          text: input.isLimited ? FOR_ITS_MODELS : focused.subscriptionProvider
            ? (focused.configured
                ? 'Press Enter to sign in again, Ctrl+X to sign out, or Ctrl+O for its models.'
                : 'Press Enter to sign in.')
            : focused.localOnly
              ? `Press Ctrl+R to look whether it runs, Enter for a key if it needs one, ${focused.keyPlace ? 'Ctrl+X to remove it, ' : ''}or Ctrl+O for its models.`
              : `Press Enter to ${focused.settings ? 'set it up, Ctrl+X to remove its key' : 'enter a key, Ctrl+X to remove it'}, or Ctrl+O for its models.`,
          style: { fg: tokens.brand },
        },
      );
    } else {
      lines.push({ text: input.isLimited ? 'Choose a provider to see more of it.' : 'Choose a provider to sign in or to enter a key.', style: { fg: tokens.textFaint } });
    }
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else if (bodyTop <= frame.bottom) {
    let curTop = bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.statusNotice && curTop <= frame.bottom) {
      const notice = noticeLine(input.statusNotice, tokens);
      for (const line of firstLines(notice.text, innerW, Math.max(1, Math.floor((frame.bottom - curTop + 1) / 2)))) {
        frame.canvas.put(frame.l, curTop, line, notice.style);
        curTop += 1;
      }
    }
    if (submodeLines.length > 0 && curTop <= frame.bottom) {
      const room = frame.bottom - curTop + 1;
      const lineCount = submodeLines.reduce((count, { text, typed }) => count + wrapLines(text, Math.max(1, innerW - 2 * INSET_PAD_X)).length + (typed ? 1 : 0), 0);
      // The address of a sign-in page can take many rows.
      const promptH = input.mode === 'sign-in' ? room : Math.min(Math.max(4, lineCount + 2), room);
      const p = inset(frame.canvas, frame.l, curTop, innerW, promptH);
      insetLines(frame.canvas, p, p.l, p.top, submodeLines);
      const afterPromptTop = curTop + promptH + 1;
      if (afterPromptTop <= frame.bottom) {
        const res = drawList(frame.canvas, { rows, top: afterPromptTop, bottom: frame.bottom, x0: frame.l, x1: frame.r });
        frame.hintRight = scrollCountText(res.above, res.below);
      }
    } else {
      // There is no room for the details beside the list, so the row says where its key is.
      const told = rows.map((row, at): KitRow => {
        const keyPlace = filtered[at]?.keyPlace;
        return keyPlace ? { ...row, desc: `${row.desc ?? ''} · ${keyPlaceLine(keyPlace)}` } : row;
      });
      const [reason]: readonly InsetLine[] = focused?.program && signInElsewhere(focused.program.status)
        ? [{ text: SIGN_IN_ELSEWHERE, style: { fg: tokens.warning } }]
        : focused ? holdReasonLines(focused, tokens) : [];
      const why = reason ? firstLines(reason.text, innerW, Math.floor((frame.bottom - curTop + 1) / 2)) : [];
      const res = drawList(frame.canvas, { rows: told, top: curTop, bottom: frame.bottom - (why.length > 0 ? why.length + 1 : 0), x0: frame.l, x1: frame.r });
      for (const [at, line] of why.entries()) frame.canvas.put(frame.l, frame.bottom - why.length + 1 + at, line, reason?.style ?? {});
      frame.hintRight = scrollCountText(res.above, res.below);
    }
  }
  return finishModal(frame);
}

/** An MCP server of a program's own settings that needs a sign-in, opened from the line that says so. */
export function buildProgramServerModal(input: {
  readonly server: ProgramServerRef;
  readonly known: ProgramServer | undefined;
  /** A sign-in to it runs on another device. */
  readonly isElsewhere?: boolean | undefined;
  readonly choices: ReadonlyArray<{ readonly id: string; readonly label: string }>;
  readonly selectedIndex: number;
  readonly programSignIn?: ProgramSignInView | undefined;
  readonly codeDraft: string;
  readonly cursor?: number | undefined;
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
      ? programSignInLines(view, input.codeDraft, input.cursor, tokens)
      : [{
          text: input.isElsewhere ? SIGN_IN_ELSEWHERE : programServerNote(input.known, program) ?? `${program} works without this server until you sign in.`,
          style: { fg: tokens.text },
        }]),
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

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** Whether "Import conversations" can ask it; what is not installed has none. ACP agents are asked one by one. */
export const keepsConversations = ({ id, installed }: Pick<DriverModalEntry, 'id' | 'installed'>): boolean =>
  id === 'acp' || (installed && KEEPS_CONVERSATIONS.some((known) => known === id));

function driverSetupLines(setup: ProgramSetup, tokens: TuiThemeTokens): InsetLine[] {
  const { problem, job } = setup;
  const terminalCommand = updateForTerminal(setup);
  return [
    { text: programVersionLine(setup), style: { fg: setup.isBehind ? tokens.warning : tokens.textMuted } },
    ...(job ? [{ text: sanitizeDisplayText(setupJobLine(job)), style: { fg: job.status === 'failed' ? tokens.warning : tokens.brand } }] : []),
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
  /** This connection may choose a program for the chat, and nothing more. */
  readonly isLimited?: boolean | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const clamped = input.drivers.length > 0 ? Math.max(0, Math.min(input.drivers.length - 1, input.selectedIndex)) : 0;
  const focused = input.drivers[clamped];
  const lacks = focused && programState(focused);

  const rows: KitRow[] = input.drivers.map((d, idx) => ({
    mark: d.active ? '★' : d.installed ? '●' : '○',
    markFg: d.active ? tokens.brand : d.installed ? tokens.success : tokens.textFaint,
    label: d.displayName,
    desc: d.id,
    right: d.active ? 'in use' : programState(d),
    rightFg: d.active ? tokens.brand : d.installed ? tokens.success : tokens.textFaint,
    muted: !d.installed,
    selected: idx === clamped,
    hitId: `drv:${idx}`,
  }));

  const frame = beginModal(input.cols, input.rows, {
    title: 'Programs',
    sub: `${input.drivers.filter((d) => d.installed).length} of ${input.drivers.length} installed`,
    hints: [
      ['↑↓', 'move'],
      ['⏎', 'use it'],
      ...(focused && focused.id !== 'native' && !input.isLimited ? [['a', 'accounts and settings'] satisfies KitHint] : []),
      ...(focused?.setup && !input.isLimited ? driverSetupKeys(focused.setup).map(({ key, label }): [string, string] => [key, label]) : []),
      ...(focused && keepsConversations(focused) && !input.isLimited ? [['o', 'import conversations'] as const] : []),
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
            ...(lacks ? [{ text: sentence(lacks), style: { fg: focused.installed ? tokens.textMuted : tokens.warning } }] : []),
            ...setupLines,
            { text: '' },
            focused.active
              ? { text: 'This chat uses it.', style: { fg: tokens.brand } }
              : { text: 'Press Enter to use it in this chat.', style: { fg: tokens.textFaint } },
          ]
        : input.isNotLoaded ? [] : [{ text: 'There are no programs.', style: { fg: tokens.textFaint } }]),
    ];
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    let curTop = input.statusNotice ? putNarrowNotice(frame, frame.top, noticeLine(input.statusNotice, tokens)) : frame.top;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    let left = Math.max(2, Math.floor((frame.bottom - curTop + 1) / 3));
    for (const { text, style } of setupLines) {
      for (const line of firstLines(text, innerW, Math.min(left, frame.bottom - curTop))) {
        frame.canvas.put(frame.l, curTop, line, style);
        curTop += 1;
        left -= 1;
      }
    }
    drawNarrowList(frame, rows, curTop);
  }
  return finishModal(frame);
}

// ---------------------------------------------------------------------------
// 17. Permissions, Rules & Exposure Modal (`/permissions`, `/rules`, `/exposure`)
// ---------------------------------------------------------------------------

export type PermissionsTab = 'rules' | 'never-run' | 'exposure';

export interface PermissionRuleEntry extends SavedRule {
  readonly id: string;
  readonly toolName: string;
  readonly action: string;
}

export interface NeverRunEntry {
  readonly id: string;
  readonly pattern: string;
  /** What the person wrote beside it. */
  readonly note?: string | undefined;
}

export interface ExposureEntry {
  readonly surface: string;
  readonly origin: string;
  readonly at: number;
}

/** Stands before the address, which can be longer than there is room for. */
const whatAndWhen = ({ surface, at }: ExposureEntry): string => `${surface}, ${new Date(at).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' })}`;

export function buildPermissionsModal(input: {
  readonly tab: PermissionsTab;
  readonly level: AutonomyLevel;
  readonly rules: readonly PermissionRuleEntry[];
  /** For the names of the projects and chats in which the rules count. */
  readonly known: KnownPlaces;
  readonly neverRun: readonly NeverRunEntry[];
  readonly exposures: readonly ExposureEntry[];
  /** Why one of the three could not be loaded. */
  readonly problems?: Partial<Record<PermissionsTab, string | undefined>> | undefined;
  readonly selectedIndex: number;
  readonly addingNeverRun: boolean;
  readonly neverRunDraft: string;
  readonly cursor?: number | undefined;
  readonly statusNotice?: string | undefined;
  readonly cols: number;
  readonly rows: number;
  readonly isLight?: boolean | undefined;
  readonly tokens?: TuiThemeTokens | undefined;
}): SurfaceLayer {
  const tokens = resolveKitTokens(input.tokens, input.isLight);
  const { neverRunDraft, cursor = neverRunDraft.length } = input;
  const neverRunLine: InsetLine = { text: '', typed: { text: neverRunDraft, cursor }, style: { fg: tokens.text } };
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
          mark: r.remark ? '!' : r.action === 'allow' ? '●' : '✕',
          markFg: r.remark ? tokens.warning : r.action === 'allow' ? tokens.success : tokens.error,
          label: r.toolName,
          desc: ruleLine(r, input.known),
          right: r.action === 'allow' ? 'allow' : 'refuse',
          rightFg: r.action === 'allow' ? tokens.success : tokens.error,
          selected: idx === clamped,
          hitId: `perm:${idx}`,
          of: r.id,
        }))
      : input.tab === 'never-run'
        ? input.neverRun.map((n, idx) => ({
            mark: '✕',
            markFg: tokens.error,
            label: n.pattern,
            desc: n.note,
            right: 'never runs',
            rightFg: tokens.error,
            selected: idx === clamped,
            hitId: `perm:${idx}`,
          }))
        : input.exposures.map((e, idx) => ({
            mark: '!',
            markFg: tokens.warning,
            label: e.origin,
            desc: e.surface,
            right: dayOrTime(e.at),
            selected: idx === clamped,
            hitId: `perm:${idx}`,
          }));

  if (rows.length === 0) {
    rows.push({
      label:
        problem
          ? NOT_LOADED
          : input.tab === 'rules'
            ? 'No rules yet.'
            : input.tab === 'never-run'
              ? 'None yet.'
              : 'This chat has read nothing from outside.',
      muted: true,
    });
  }

  const hints: KitHint[] = input.addingNeverRun
    ? [['⏎', 'add'], ['esc', 'cancel']]
    : input.tab === 'rules'
      ? [['tab', 'section'], ['↑↓', 'move'], ['d', 'remove'], ['esc', 'close']]
      : input.tab === 'never-run'
        ? [['tab', 'section'], ['↑↓', 'move'], ['a', 'add'], ['d', 'remove'], ['esc', 'close']]
        : [['tab', 'section'], ['↑↓', 'move'], ['c', 'empty the list'], ['esc', 'close']];

  const frame = beginModal(input.cols, input.rows, {
    title: 'Permissions',
    sub: `autonomy: ${getAutonomyLevelSpec(input.level).label}`,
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
      { id: 'ptab:never-run', label: `Commands that never run${countOf('never-run', input.neverRun)}`, active: input.tab === 'never-run' },
      { id: 'ptab:exposure', label: `Read from outside${countOf('exposure', input.exposures)}`, active: input.tab === 'exposure' },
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
        { text: 'Command that never runs', style: { fg: tokens.brand, bold: true } },
        { text: 'It is refused at every autonomy level, also at YOLO.', style: { fg: tokens.textMuted } },
        { text: '' },
        neverRunLine,
      );
    } else if (input.tab === 'rules') {
      const r = input.rules[clamped];
      if (r) {
        lines.push(
          { text: r.toolName, style: { fg: tokens.text, bold: true } },
          { text: `${r.action === 'allow' ? 'Allow' : 'Refuse'}: ${ruleLine(r, input.known)}`, style: { fg: r.action === 'allow' ? tokens.success : tokens.error } },
          ...(r.remark ? [{ text: '' }, { text: r.remark, style: { fg: tokens.warning } }] : []),
          { text: '' },
          { text: 'Press d to remove this rule. Without it, the autonomy level decides.', style: { fg: tokens.textFaint } },
          { text: 'Rules are for GoodVibes\' own agent. Programs such as Claude Code and Codex go by rules of their own.', style: { fg: tokens.textFaint } },
        );
      } else {
        lines.push({ text: 'A rule comes from your answer to a question of GoodVibes\' own agent, when it is to count from then on. Programs such as Claude Code and Codex go by rules of their own.', style: { fg: tokens.textFaint } });
      }
    } else if (input.tab === 'never-run') {
      const n = input.neverRun[clamped];
      if (n) {
        lines.push(
          { text: n.pattern, style: { fg: tokens.error, bold: true } },
          ...(n.note ? [{ text: n.note, style: { fg: tokens.textMuted } }] : []),
          { text: '' },
          { text: 'Press a to add another one, or d to remove it.', style: { fg: tokens.textFaint } },
        );
      } else {
        lines.push(
          { text: 'A command that stands here is refused at every autonomy level, also at YOLO.', style: { fg: tokens.textMuted } },
          { text: '' },
          { text: 'Press a to add one.', style: { fg: tokens.brand } },
        );
      }
    } else {
      const e = input.exposures[clamped];
      if (e) {
        lines.push(
          { text: whatAndWhen(e), style: { fg: tokens.textMuted } },
          { text: e.origin, style: { fg: tokens.warning, bold: true } },
          { text: '' },
          { text: 'Press c to empty this list. The chat itself does not change.', style: { fg: tokens.textFaint } },
        );
      } else if (!problem) {
        lines.push({ text: 'Web pages, mails, CI logs, channels and MCP servers stand here once the chat has read from them. That never locks it or makes it ask more.', style: { fg: tokens.textMuted } });
      }
    }
    insetLines(frame.canvas, p, p.l, p.top, lines);
  } else {
    const curTop = statusNotice ? putNarrowNotice(frame, bodyTop, noticeLine(statusNotice, tokens)) : bodyTop;
    const innerW = Math.max(1, frame.r - frame.l + 1);
    if (input.addingNeverRun && curTop <= frame.bottom) {
      const promptLines: InsetLine[] = [
        { text: 'Command that never runs', style: { fg: tokens.brand, bold: true } },
        neverRunLine,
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
      const rule = input.tab === 'rules' ? input.rules[clamped] : undefined;
      const never = input.tab === 'never-run' ? input.neverRun[clamped] : undefined;
      const read = input.tab === 'exposure' ? input.exposures[clamped] : undefined;
      drawNarrowList(frame, rows, curTop, {
        text: rule ? [`${rule.toolName}: ${ruleLine(rule, input.known)}`, rule.remark].filter(Boolean).join('. ')
          : never ? [never.pattern, never.note].filter(Boolean).join(' · ')
          : read ? `${whatAndWhen(read)} · ${read.origin}` : '',
        style: { fg: tokens.textMuted },
      });
    }
  }
  return finishModal(frame);
}
