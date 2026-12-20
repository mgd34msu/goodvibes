export type WorkSubTab = 'contracts' | 'automation' | 'approvals' | 'fleet' | 'usage';

export interface TabDeepLinkRequest<T extends string> {
  readonly tab: T;
  readonly seq: number;
}

export function resolveTabDeepLink<T extends string>(
  input: T | TabDeepLinkRequest<T> | undefined,
): { readonly tab?: T; readonly seq?: number } {
  if (input === undefined) return {};
  if (typeof input === 'string') return { tab: input };
  return { tab: input.tab, seq: input.seq };
}

export interface PendingApprovalDeepLink {
  readonly approvalId: string;
  readonly action?: 'approve' | 'deny' | undefined;
}

/** Normalize hash or path-only deep-link routes (`#/work`, `/#/work`, `/work`, `work?x=1`) into a clean route string. */
export function normalizeDeepLinkPath(rawHash: string): string {
  return rawHash.replace(/^\/?(?:#\/?)?/, '').trim();
}

/**
 * Parse a plugin page deep link (`#/plugins/<pluginId>:<panelId>`) and return the
 * normalized `<pluginId>:<panelId>` key, or `undefined` when not targeting a specific panel.
 */
export function parsePluginPageDeepLink(rawHash: string): string | undefined {
  const clean = normalizeDeepLinkPath(rawHash).split('?')[0]?.trim() ?? '';
  if (!clean.startsWith('plugins/')) return undefined;
  const rawKey = clean.slice('plugins/'.length).trim();
  if (!rawKey) return undefined;
  let decoded = rawKey;
  try {
    decoded = decodeURIComponent(rawKey).trim();
  } catch {
    return undefined;
  }
  if (!decoded || decoded.length > 260 || /[\s\x00-\x1f\x7f]/.test(decoded) || !decoded.includes(':')) {
    return undefined;
  }
  return decoded;
}

export function parseWorkApprovalParams(params: URLSearchParams): {
  readonly initialTab?: WorkSubTab;
  readonly pendingApproval?: PendingApprovalDeepLink;
} {
  const approvalId = params.get('approvalId')?.trim() || '';
  const rawAction = params.get('approvalAction')?.trim();
  const action = rawAction === 'approve' || rawAction === 'deny' ? rawAction : undefined;
  const rawTab = params.get('tab')?.trim();
  if (approvalId) {
    return {
      initialTab: 'approvals',
      pendingApproval: { approvalId, ...(action ? { action } : {}) },
    };
  }
  if (
    rawTab === 'contracts'
    || rawTab === 'automation'
    || rawTab === 'approvals'
    || rawTab === 'fleet'
    || rawTab === 'usage'
  ) {
    return { initialTab: rawTab };
  }
  return {};
}

export function parseContractCriteria(goal: string, rawCriteria?: string): string[] {
  const parseLines = (text: string): string[] =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim())
      .filter((line) => line.length > 0);

  if (rawCriteria) {
    const explicit = parseLines(rawCriteria);
    if (explicit.length > 0) return explicit;
  }
  const fromGoal = parseLines(goal);
  if (fromGoal.length > 0) return fromGoal;
  const trimmedGoal = goal.trim();
  return trimmedGoal ? [trimmedGoal] : [];
}
