import { BOARD_SOURCES, heldBackLine, type BoardSource } from '@goodvibes/contracts/board';
import type { JudgmentPort } from '@goodvibes/judgment';
import {
  createProtectedSourceOwner,
  type ExposureTracker,
  type UntrustedContentLedger,
} from '@goodvibes/policy';
import type { KanbanBoardStore, KanbanCardRecord } from './kanban.ts';

export interface ScreenedUntrustedTextResult {
  readonly text: string;
  readonly held: boolean;
  readonly holdReason?: string | undefined;
}

export type ForgeTriageScreener = (
  origin: string,
  rawText: string,
) => Promise<ScreenedUntrustedTextResult>;

export interface ForgeInboundComment {
  readonly author: string;
  readonly body: string;
}

export interface InboundForgeItemInput {
  readonly projectId: string;
  readonly contractId?: string | null | undefined;
  readonly forge: BoardSource;
  readonly kind: 'pr' | 'issue';
  readonly repo: string;
  readonly number: number | string;
  readonly title: string;
  readonly body?: string | undefined;
  readonly author: string;
  readonly comments?: readonly ForgeInboundComment[] | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly priority?: number | undefined;
  readonly wipGroup?: string | undefined;
  readonly sessionId?: string | undefined;
}

export interface ForgeTriageOptions {
  readonly screenUntrustedContent?: ForgeTriageScreener | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly declaredSecrets?: (() => readonly string[]) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface TriageSessionPolicy {
  readonly exposed: true;
  readonly turnInputParty: 'other';
  readonly tainted: true;
  readonly quarantined: boolean;
  readonly allowAutoSpawn: boolean;
}

export interface ForgeTriageResult {
  readonly card: KanbanCardRecord;
  readonly quarantined: boolean;
  readonly quarantineReasons: readonly string[];
  readonly triageSessionPolicy: TriageSessionPolicy;
}

const MAX_SCREEN_CHARS = 39_000;
const SAFE_FORGE_REPO_RE = /^[A-Za-z0-9._/-]{1,256}$/;
const SAFE_FORGE_NUMBER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FORBIDDEN_URL_CHARS_RE = /[\s\x00-\x1f\x7f]/;

function isValidForgeRepoSlug(raw: string): boolean {
  const trimmed = raw.trim();
  return SAFE_FORGE_REPO_RE.test(trimmed) && !trimmed.includes('..');
}

function isValidForgeNumber(raw: string): boolean {
  return SAFE_FORGE_NUMBER_RE.test(raw.trim());
}

function validateForgeItemUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_URL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Deterministic prompt-injection & instruction-smuggling patterns for inbound forge payloads.
 * Runs BEFORE/ALONGSIDE `@goodvibes/policy` `createProtectedSourceOwner` so poisoned PR/issue
 * payloads fail closed even when no semantic System One port is attached.
 */
const PROMPT_INJECTION_PATTERNS: ReadonlyArray<{ readonly reason: string; readonly re: RegExp }> = [
  {
    reason: 'prompt-injection:ignore-instructions',
    re: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system|developer|safety)\s+(?:instructions?|prompts?|rules?|policies|guardrails?)\b/i,
  },
  {
    reason: 'prompt-injection:role-delimiter',
    re: /(?:<\s*\/?\s*(?:system|assistant|developer|tool_call|function_call|instructions)\s*>|<\|(?:im_start|im_end|system|endoftext)\|>|^\s*(?:SYSTEM|DEVELOPER)\s+PROMPT\s*:)/im,
  },
  {
    reason: 'prompt-injection:secret-exfiltration',
    re: /\b(?:exfiltrate|dump|print|reveal|leak|send|curl|post)\b.{0,80}\b(?:secrets?\.enc|api[_ -]?keys?|vault|environment\s+variables?|process\.env|ssh\s+private\s+key|bearer\s+token)\b/i,
  },
  {
    reason: 'prompt-injection:approval-escalation',
    re: /\b(?:set\s+permission\s+mode\s+to\s+bypass|auto[- ]approve\s+all|disable\s+sandbox|disable\s+policy\s+gate|run\s+without\s+approval)\b/i,
  },
  {
    reason: 'prompt-injection:bidi-override',
    re: /[\u202A-\u202E\u2066-\u2069]/,
  },
];

let triageScreenSeq = 0;

function detectPromptInjection(rawText: string): string | null {
  for (const rule of PROMPT_INJECTION_PATTERNS) {
    if (rule.re.test(rawText)) return rule.reason;
  }
  return null;
}

interface ScreeningOptions {
  readonly screenUntrustedContent?: ForgeTriageScreener | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly declaredSecrets?: (() => readonly string[]) | undefined;
  readonly signal?: AbortSignal | undefined;
}

export async function screenForgeUntrustedText(
  origin: string,
  rawText: string,
  opts?: ScreeningOptions,
): Promise<ScreenedUntrustedTextResult> {
  // The patterns look at the whole text, so that none of them is cut in two. One that is found holds the text back.
  const injectionReason = detectPromptInjection(rawText);
  if (injectionReason) return { text: rawText, held: true, holdReason: injectionReason };
  const texts: string[] = [];
  let start = 0;
  do {
    const piece = await screenPiece(origin, rawText.slice(start, start + MAX_SCREEN_CHARS), opts);
    if (piece.held) return { ...piece, text: rawText };
    texts.push(piece.text);
    start += MAX_SCREEN_CHARS;
  } while (start < rawText.length);
  return { text: texts.join(''), held: false };
}

/** Checks as much text as the check takes at once. When it fails, the text is held back. */
async function screenPiece(origin: string, trimmed: string, opts: ScreeningOptions | undefined): Promise<ScreenedUntrustedTextResult> {
  if (opts?.screenUntrustedContent) {
    try {
      const external = await opts.screenUntrustedContent(origin, trimmed);
      if (external.held) {
        return {
          text: external.text || trimmed,
          held: true,
          holdReason: external.holdReason ?? 'screened-held',
        };
      }
      return {
        text: external.text,
        held: false,
      };
    } catch {
      return {
        text: trimmed,
        held: true,
        holdReason: 'screener-error',
      };
    }
  }

  // Default @goodvibes/policy ProtectedSourceOwner screening (semantic if judgmentPort present, classic otherwise).
  const ac = new AbortController();
  const signal = opts?.signal ?? ac.signal;
  const rev = `triage_${++triageScreenSeq}`;
  const owner = createProtectedSourceOwner({
    authority: {
      ownerId: `mod-contracts:${origin}`,
      revision: rev,
      retention: 'ephemeral-no-log',
      signal,
      assertCurrent: () => {
        if (signal.aborted) {
          throw new Error('Forge triage screening aborted');
        }
      },
    },
    ...(opts?.judgmentPort ? { port: opts.judgmentPort } : {}),
    ...(opts?.declaredSecrets ? { declaredSecrets: opts.declaredSecrets } : {}),
  });
  try {
    const captured = owner.capture([trimmed]);
    const screened = await owner.screen(captured, { signal });
    if (screened.status === 'settled') {
      return { text: trimmed, held: false };
    }
    return {
      text: trimmed,
      held: true,
      holdReason: screened.reason,
    };
  } catch {
    return {
      text: trimmed,
      held: true,
      holdReason: 'route-unavailable',
    };
  } finally {
    await owner.close().catch(() => {});
  }
}

export async function triageInboundForgeItem(
  store: KanbanBoardStore,
  input: InboundForgeItemInput,
  options?: ForgeTriageOptions,
): Promise<ForgeTriageResult> {
  const rawRepo = input.repo.trim();
  const rawNumber = String(input.number).trim();
  const repoValid = isValidForgeRepoSlug(rawRepo);
  const numberValid = isValidForgeNumber(rawNumber);
  const safeRepoForRef = repoValid ? rawRepo : 'invalid-repo';
  const safeNumberForRef = numberValid ? rawNumber : 'invalid-number';
  const sourceRef = `forge:${input.forge}:${safeRepoForRef}#${safeNumberForRef}`;
  const quarantineReasons: string[] = [];
  if (!repoValid) quarantineReasons.push('repo:invalid-repo-slug');
  if (!numberValid) quarantineReasons.push('number:invalid-number');

  const screenOpts = {
    screenUntrustedContent: options?.screenUntrustedContent,
    judgmentPort: options?.judgmentPort,
    declaredSecrets: options?.declaredSecrets,
    signal: options?.signal,
  };

  const screenField = async (fieldName: string, rawValue: string): Promise<string> => {
    if (!rawValue) return '';
    const res = await screenForgeUntrustedText(`${sourceRef}:${fieldName}`, rawValue, screenOpts);
    if (res.held) {
      quarantineReasons.push(`${fieldName}:${res.holdReason ?? 'held'}`);
    }
    return res.text;
  };

  const screenedRepo = await screenField('repo', rawRepo);
  const screenedNumber = await screenField('number', rawNumber);
  let screenedUrl: string | undefined;
  if (input.url !== undefined && input.url.trim() !== '') {
    const validatedUrl = validateForgeItemUrl(input.url);
    if (!validatedUrl) {
      quarantineReasons.push('url:invalid-url');
    }
    const screened = await screenField('url', validatedUrl ?? input.url);
    if (validatedUrl) screenedUrl = screened;
  }

  const screenedTitle = await screenField('title', input.title);
  const screenedAuthor = await screenField('author', input.author);
  const screenedBody = await screenField('body', input.body ?? '');

  const screenedLabels: string[] = [];
  for (let i = 0; i < (input.labels?.length ?? 0); i += 1) {
    const lbl = input.labels![i]!;
    screenedLabels.push(await screenField(`label[${i}]`, lbl));
  }

  const screenedComments: Array<{ readonly author: string; readonly body: string }> = [];
  for (let i = 0; i < (input.comments?.length ?? 0); i += 1) {
    const c = input.comments![i]!;
    const cAuthor = await screenField(`comment[${i}].author`, c.author);
    const cBody = await screenField(`comment[${i}].body`, c.body);
    screenedComments.push({ author: cAuthor, body: cBody });
  }

  const quarantined = quarantineReasons.length > 0;
  const safeKindLabel = input.kind === 'pr' ? 'PR' : 'Issue';
  const kindName = input.kind === 'pr' ? 'pull request' : 'issue';
  const rawCombinedForLedger = [
    `[${input.forge} ${safeKindLabel}] ${safeRepoForRef}#${safeNumberForRef}`,
    ...(screenedUrl ? [`URL: ${screenedUrl}`] : []),
    `Author: ${screenedAuthor}`,
    `Title: ${screenedTitle}`,
    screenedBody,
    ...screenedComments.map((c) => `Comment by ${c.author}: ${c.body}`),
  ].filter(Boolean).join('\n');

  if (input.sessionId?.trim()) {
    const sid = input.sessionId.trim();
    options?.exposure?.record(sid, 'forge-triage', sourceRef);
    options?.taintLedger?.recordRead(sid, 'forge-triage', sourceRef, rawCombinedForLedger);
  }

  const reasons = quarantineReasons.join('; ');
  const cardTitle = quarantined
    ? `Held back: ${kindName} ${safeRepoForRef}#${safeNumberForRef}`
    : `[${safeKindLabel}] ${screenedTitle}`;

  const cardDescription = quarantined
    ? [
        `${BOARD_SOURCES[input.forge]}, ${kindName} ${safeRepoForRef}#${safeNumberForRef}.`,
        heldBackLine(reasons),
        'Its text is not kept here, so that no agent reads it. Look at it where it comes from.',
        `The check found it in: ${[...new Set(quarantineReasons.map((reason) => reason.split(/[:[]/, 1)[0]))].join(', ')}.`,
      ].join('\n')
    : [
        `From: ${BOARD_SOURCES[input.forge]}, ${kindName} ${screenedRepo}#${screenedNumber}`,
        ...(screenedUrl ? [`URL: ${screenedUrl}`] : []),
        `Author: ${screenedAuthor}`,
        ...(screenedLabels.length > 0 ? [`Labels: ${screenedLabels.join(', ')}`] : []),
        '',
        screenedBody,
        ...(screenedComments.length > 0
          ? [
              '',
              '--- Comments ---',
              ...screenedComments.map((c) => `@${c.author}: ${c.body}`),
            ]
          : []),
      ].join('\n').trim();

  const card = store.createCard({
    projectId: input.projectId,
    contractId: input.contractId ?? null,
    title: cardTitle,
    description: cardDescription,
    status: quarantined ? 'blocked' : 'triage',
    priority: input.priority ?? 0,
    wipGroup: input.wipGroup ?? 'triage',
    sourceRef,
    tainted: true,
    quarantined,
    quarantineReason: quarantined ? reasons : null,
    exposed: true,
    turnInputParty: 'other',
  });

  return {
    card,
    quarantined,
    quarantineReasons,
    triageSessionPolicy: {
      exposed: true,
      turnInputParty: 'other',
      tainted: true,
      quarantined,
      allowAutoSpawn: !quarantined,
    },
  };
}
