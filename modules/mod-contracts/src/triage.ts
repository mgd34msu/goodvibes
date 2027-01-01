import { BOARD_SOURCES, type BoardSource } from '@goodvibes/contracts/board';
import { isTooLongToRead, type JudgmentPort } from '@goodvibes/judgment';
import {
  exportPrivacyBattery,
  piecesToScreen,
  type ExposureTracker,
  type UntrustedContentLedger,
} from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import type { KanbanBoardStore, KanbanCardRecord } from './kanban.ts';
import { noAnswerFrom } from './missing-verdict.ts';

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
  readonly judgmentPort?: JudgmentPort | undefined;
  /** Without a port: why the decision model that is set can't be asked, in a sentence. Undefined when none is set. */
  readonly whyNotAsked?: string | undefined;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  /** Not shown to the decision model. */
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
  /** Why the decision model that is set did not check the text, in a sentence. The checks that need no model were made. */
  readonly notChecked?: string | undefined;
  readonly triageSessionPolicy: TriageSessionPolicy;
}

/** In no name of an owner, a project or a repository at any of the forges. There are names with spaces, `~`, `+`, parentheses and letters of every script. */
const IS_IN_NO_NAME = /[\\:*?"<>|;#${},=[\]\p{Cc}\p{Surrogate}]/u;
/** In no name of another place either. */
const IS_NO_TEXT = /[\p{Cc}\p{Surrogate}]/u;
const SAFE_FORGE_NUMBER_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** What GitHub, GitLab and others write before a number. */
const NUMBER_SIGN_RE = /^[#!]\s*(?=\S)/;
const FORBIDDEN_URL_CHARS_RE = /[\s\x00-\x1f\x7f]/;

const isRepositoryName = (forge: BoardSource, name: string): boolean =>
  !(forge === 'generic' ? IS_NO_TEXT : IS_IN_NO_NAME).test(name) && !name.split('/').some((part) => part.trim() === '..');

function validateForgeItemUrl(raw: string): string | null {
  if (FORBIDDEN_URL_CHARS_RE.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/** What a text has that gives instructions to an agent instead of telling the user something. Found without a decision model. */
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

const detectPromptInjection = (text: string): string | undefined =>
  PROMPT_INJECTION_PATTERNS.find(({ re }) => re.test(text))?.reason;

/** A decision model that can't read this much at once is not asked in smaller pieces. */
const LEAST_CHARS = 4_000;

/** Whether the decision model is sure that the text holds something private. What it can't read at once it gets in smaller pieces. */
async function isSurelyPrivate(port: JudgmentPort, text: string, signal: AbortSignal, pieces = piecesToScreen(text)): Promise<boolean> {
  for (const excerpt of pieces) {
    try {
      const run = await exportPrivacyBattery.run(port, { excerpt }, { site: 'mod-contracts.triage', signal });
      const { outcome, verdict } = run.readings.contains_private_data;
      const isPrivate = outcome === 'act' && verdict === 'yes';
      run.recordAction(isPrivate ? 'triage:held-back' : 'triage:to-sort');
      if (isPrivate) return true;
    } catch (err) {
      if (!isTooLongToRead(err) || excerpt.length < LEAST_CHARS) throw err;
      if (await isSurelyPrivate(port, excerpt, signal, piecesToScreen(excerpt, Math.ceil(excerpt.length * 0.6)))) return true;
    }
  }
  return false;
}

/**
 * Puts an item on the board to be sorted. One whose text gives instructions to an agent, or holds something private by
 * what the decision model says, is held back: the user sees all of it, and no agent gets it until the user moves it.
 */
export async function triageInboundForgeItem(
  board: Pick<KanbanBoardStore, 'createCard'>,
  input: InboundForgeItemInput,
  options?: ForgeTriageOptions,
): Promise<ForgeTriageResult> {
  const { forge, kind, author, body = '', labels = [], comments = [] } = input;
  const repo = input.repo.trim();
  const number = String(input.number).trim().replace(NUMBER_SIGN_RE, '');
  const givenUrl = input.url?.trim() ?? '';
  const url = givenUrl && validateForgeItemUrl(givenUrl);
  const isRepoValid = isRepositoryName(forge, repo);
  const isNumberValid = SAFE_FORGE_NUMBER_RE.test(number);
  // A name can have spaces, so it can also be a sentence to an agent.
  const refRepo = isRepoValid && detectPromptInjection(repo) === undefined ? repo : 'invalid-repo';
  const sourceRef = `forge:${forge}:${refRepo}#${isNumberValid ? number : 'invalid-number'}`;

  const parts: ReadonlyArray<readonly [part: string, text: string]> = [
    ['repo', repo],
    ['number', number],
    ['url', givenUrl],
    ['title', input.title],
    ['author', author],
    ['body', body],
    ...labels.map((label, i) => [`label[${i}]`, label] as const),
    ...comments.flatMap((comment, i) => [[`comment[${i}].author`, comment.author], [`comment[${i}].body`, comment.body]] as const),
  ];
  const quarantineReasons = [
    ...(isRepoValid ? [] : ['repo:invalid-repo-slug']),
    ...(isNumberValid ? [] : ['number:invalid-number']),
    ...(url === null ? ['url:invalid-url'] : []),
    ...parts.flatMap(([part, text]) => {
      const found = detectPromptInjection(text);
      return found === undefined ? [] : [`${part}:${found}`];
    }),
  ];

  const title = `[${kind === 'pr' ? 'PR' : 'Issue'}] ${input.title}`;
  const description = [
    `From: ${BOARD_SOURCES[forge]}, ${kind === 'pr' ? 'pull request' : 'issue'} ${repo}#${number}`,
    ...(givenUrl ? [`URL: ${url ?? givenUrl}`] : []),
    `Author: ${author}`,
    ...(labels.length > 0 ? [`Labels: ${labels.join(', ')}`] : []),
    '',
    body,
    ...(comments.length > 0 ? ['', '--- Comments ---', ...comments.map((comment) => `@${comment.author}: ${comment.body}`)] : []),
  ].join('\n').trim();

  let notChecked: string | undefined;
  // What is held back anyway needs no answer.
  if (quarantineReasons.length === 0) {
    const port = options?.judgmentPort;
    if (port === undefined) {
      notChecked = options?.whyNotAsked;
    } else {
      const text = redactLocalText(`${title}\n${description}`, options?.declaredSecrets?.() ?? []);
      const signal = options?.signal ?? new AbortController().signal;
      try {
        if (await isSurelyPrivate(port, text, signal)) quarantineReasons.push('item:protected-input');
      } catch (err) {
        signal.throwIfAborted();
        notChecked = noAnswerFrom(err).why;
      }
    }
  }

  const quarantined = quarantineReasons.length > 0;
  const card = board.createCard({
    projectId: input.projectId,
    contractId: input.contractId ?? null,
    title,
    description,
    status: quarantined ? 'blocked' : 'triage',
    priority: input.priority ?? 0,
    wipGroup: input.wipGroup ?? 'triage',
    sourceRef,
    tainted: true,
    quarantined,
    quarantineReason: quarantined ? quarantineReasons.join('; ') : null,
    unchecked: notChecked !== undefined,
    exposed: true,
    turnInputParty: 'other',
  });

  const sessionId = input.sessionId?.trim();
  if (sessionId) {
    options?.exposure?.record(sessionId, 'forge-triage', sourceRef);
    options?.taintLedger?.recordRead(sessionId, 'forge-triage', sourceRef, `${card.title}\n${card.description}`);
  }

  return {
    card,
    quarantined,
    quarantineReasons,
    ...(notChecked === undefined ? {} : { notChecked }),
    triageSessionPolicy: {
      exposed: true,
      turnInputParty: 'other',
      tainted: true,
      quarantined,
      allowAutoSpawn: !quarantined,
    },
  };
}
