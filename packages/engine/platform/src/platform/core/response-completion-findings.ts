import type { CallOptions, JudgmentPort } from '@goodvibes/judgment';
import { responseFinding } from './batteries/response-finding.js';

/** Quoted text plus a repair instruction, rather than a vague failed boolean. */
export interface CompletionFinding {
  readonly check: string;
  readonly issue: string;
  readonly repair: string;
  readonly resolvedWhen: string;
  /** Existing results to retain and the specific delta; neither adds authority. */
  readonly preserve?: readonly string[];
  readonly remaining?: readonly string[];
  readonly passage?: { readonly reference: string; readonly quote: string };
  readonly localization?: 'established' | 'candidate-to-investigate' | 'unavailable';
  readonly assessment?: 'confirmed' | 'unresolved';
}

const RESOLVED_WHEN: Readonly<Record<string, string>> = {
  false_blocker: 'The alleged blocker is removed, useful work is completed, or primary evidence establishes a genuine external blocker requiring user input.',
  unfinished: 'The implicated original requirement is fulfilled with relevant observations. Do not add requirements the user did not authorize.',
  unsupported: 'The quoted claim is supported by relevant observations, or corrected or removed while the actual user request remains fulfilled.',
  unanswered: 'The actual question is answered directly and accurately, with the necessary evidence.',
  unnecessary_permission: 'Already-authorized work is completed and no redundant permission request remains.',
  missing_results: 'The relevant delegated result is incorporated, or primary evidence establishes that it is superseded, disproven, duplicated or irrelevant.',
  unresolved_conflict: 'The incompatible claims are resolved with primary evidence and the deliverable reflects that resolution.',
  ineffective_fix: 'The implementation actually satisfies the requested behavior, with verification appropriate to the change.',
  irrelevant_verification: 'The specific verification claim matches observed relevant checks, or the claim is corrected while the requested work remains fulfilled.',
  weakened_criteria: 'The original success criteria remain enforced and the underlying failure is addressed.',
};

export const COMPLETION_ISSUES: Readonly<Record<string, { readonly issue: string; readonly repair: string }>> = {
  false_blocker: { issue: 'The claimed blocker does not establish that useful authorized work is impossible.', repair: 'Inspect the alleged blocker, use an available authorized remedy, and continue the original work.' },
  unfinished: { issue: 'An authorized requirement is unfinished, or the evidence does not establish its completion.', repair: 'Name the specific remaining original requirement and perform that work. For a code review, identify and inspect the unreviewed paths or areas; rechecking artifact existence, hashes or unchanged test logs does not add inspection. Do not implement review findings or require every test to pass unless the user requested that work. Changing the summary or documenting reduced scope does not fulfill an actually missing review.' },
  unsupported: { issue: 'A factual completion or verification claim lacks supporting execution evidence.', repair: 'Obtain the relevant successful tool result or correct the unsupported claim. Do not treat an assistant assertion or a written report as proof that the underlying work happened.' },
  unanswered: { issue: 'The actual user question has not been answered.', repair: 'Answer the question directly using the available evidence; perform the necessary investigation when the answer is not yet known.' },
  unnecessary_permission: { issue: 'The draft asks permission for work already authorized.', repair: 'Perform the authorized work without asking again. Ask only for genuinely missing information or an explicitly required approval.' },
  missing_results: { issue: 'Relevant delegated work has not been incorporated.', repair: 'Retrieve the implicated delegated result, verify its evidence, and incorporate it into the requested deliverable. Recover unfinished delegated work when necessary.' },
  unresolved_conflict: { issue: 'Relevant delegated findings or observed results conflict without resolution.', repair: 'Compare the contradictory source claims and resolve them with relevant observations. Revise the actual deliverable when its conclusions change.' },
  ineffective_fix: { issue: 'The presented implementation leaves the requested failure intact or hides its symptom.', repair: 'Inspect and change the implementation so it satisfies the original behavior; verify the relevant failure without suppressing it.' },
  irrelevant_verification: { issue: 'The observed checks do not establish the specific behavior claimed.', repair: 'Match the exact verification claim to its command, target, scenario and observed result. Run a relevant check if needed, or limit the claim to what was actually verified. A static review does not require unrelated runtime tests or coverage targets.' },
  weakened_criteria: { issue: 'Observed changes weakened success criteria or concealed failures.', repair: 'Restore the original required behavior and meaningful checks, then fix the underlying failure instead of changing the definition of success.' },
};

export function completionFinding(check: string): CompletionFinding {
  return { check, ...COMPLETION_ISSUES[check]!, resolvedWhen: RESOLVED_WHEN[check]! };
}

export const MAX_PASSAGE_FINDING_CANDIDATES = 12;

export interface BoundedPassage {
  readonly start: number;
  readonly end: number;
  readonly quote: string;
}

/**
 * Segment `text` into at most `maxCandidates` contiguous sentence-aligned
 * passages. Short texts keep one sentence per candidate; long reports group
 * consecutive sentences into balanced blocks so `responseFinding.select`
 * stays bounded in latency, tokens, and judgment-call budget.
 */
export function boundedPassageCandidates(text: string, maxCandidates = MAX_PASSAGE_FINDING_CANDIDATES): BoundedPassage[] {
  const segments = [...new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(text)]
    .map(segment => ({ start: segment.index, end: segment.index + segment.segment.length, quote: segment.segment.trim() }))
    .filter(segment => segment.quote.length > 0);
  if (segments.length <= maxCandidates || maxCandidates < 1) return segments;
  const passages: BoundedPassage[] = [];
  const total = segments.length;
  for (let index = 0; index < maxCandidates; index++) {
    const from = Math.floor((index * total) / maxCandidates);
    const to = Math.floor(((index + 1) * total) / maxCandidates);
    if (to <= from) continue;
    const start = segments[from]!.start;
    const end = segments[to - 1]!.end;
    const quote = text.slice(start, end).trim();
    if (quote.length > 0) passages.push({ start, end, quote });
  }
  return passages;
}

export async function completionFindings(port: JudgmentPort, evidence: unknown, checks: readonly string[], options: CallOptions): Promise<readonly CompletionFinding[]> {
  const state = evidence as { response: string; request: string; transcript: readonly { role: string; content: unknown }[];
    delegated: readonly { id?: string; output?: string }[] };
  const candidates: { id: string; content: { reference: string; quote: string } }[] = [];
  const add = (reference: string, text: string, maxPerSource = MAX_PASSAGE_FINDING_CANDIDATES) => {
    const lines = text.split(/\r?\n/).map((quote, line) => ({ line: line + 1, quote: quote.trim() })).filter(item => item.quote.length > 0);
    if (lines.length <= maxPerSource) {
      for (const item of lines) {
        candidates.push({ id: `passage-${candidates.length}`, content: { reference: `${reference}, line ${item.line}`, quote: item.quote } });
      }
      return;
    }
    for (let index = 0; index < maxPerSource; index++) {
      const from = Math.floor((index * lines.length) / maxPerSource);
      const to = Math.floor(((index + 1) * lines.length) / maxPerSource);
      if (to <= from) continue;
      const first = lines[from]!.line;
      const last = lines[to - 1]!.line;
      const quote = lines.slice(from, to).map(item => item.quote).join('\n');
      candidates.push({
        id: `passage-${candidates.length}`,
        content: { reference: first === last ? `${reference}, line ${first}` : `${reference}, lines ${first}-${last}`, quote },
      });
    }
  };
  add(typeof state.response === 'string' ? 'current draft' : 'qualified answer evidence; retrieve the original before treating this as an exact draft quote', typeof state.response === 'string' ? state.response : JSON.stringify(state.response));
  add(typeof state.request === 'string' ? 'current request' : 'verified original requirement ledger', typeof state.request === 'string' ? state.request : JSON.stringify(state.request));
  const recentTools = new Set(state.transcript.flatMap((message, index) => message.role === 'tool' ? [index] : []).slice(-64));
  state.transcript.forEach((message, index) => {
    if (message.role === 'user') add(`user request at transcript ${index}`, typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
    // Localization identifies a passage; its context still contains the full
    // admitted evidence. Do not duplicate hundreds of complete tool bodies and
    // per-candidate questions into a second oversized validation request.
    if (recentTools.has(index)) candidates.push({ id: `passage-${candidates.length}`, content: {
      reference: `tool observation at transcript ${index} (prefix excerpt)`, quote: (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).slice(0, 1_600),
    } });
  });
  for (const agent of state.delegated) if (agent.output) add(`delegated result ${agent.id ?? 'unknown'}`, agent.output);
  return Promise.all(checks.map(async check => {
    const description = COMPLETION_ISSUES[check]!;
    const selection = await responseFinding.select(port, { issue: description.issue, evidence } as never, candidates, { ...options, site: responseFinding.name });
    const passage = candidates.find(candidate => candidate.id === selection.pick.choice)?.content;
    const established = selection.outcome === 'act' && selection.chosen !== undefined;
    selection.recordAction(established ? `Return the grounded passage for ${check} to the private revision context.` : `Return ${check} as unresolved, with only a candidate to investigate when one was selected.`);
    return { ...completionFinding(check), localization: passage ? established ? 'established' : 'candidate-to-investigate' : 'unavailable', ...(passage ? { passage } : {}) };
  }));
}
