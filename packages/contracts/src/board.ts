/** The board of a project and what comes onto it, and the skills that were proposed, as every app shows them. Loads without zod. */
import { DATE_LANGUAGE } from './date-language.ts';

export const BOARD_COLUMNS = ['backlog', 'triage', 'ready', 'in_progress', 'review', 'done', 'blocked'] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];
export const BOARD_COLUMN_NAMES: Readonly<Record<BoardColumn, string>> = {
  backlog: 'Backlog',
  triage: 'To sort',
  ready: 'Ready',
  in_progress: 'In progress',
  review: 'In review',
  done: 'Done',
  blocked: 'Blocked',
};

export interface BoardCard {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly description: string;
  readonly status: BoardColumn;
  /** Counts the changes: a change that was made to an older one is refused. */
  readonly version: number;
  /** Who took the card last, and until when it is theirs. */
  readonly leaseOwner: string | null;
  readonly hasActiveLease: boolean;
  readonly leaseExpiresAt: number | null;
  /** Its text did not pass the check. No agent gets the card. */
  readonly quarantined: boolean;
  readonly quarantineReason: string | null;
  /** The decision model that is set did not check its text, because it failed. */
  readonly unchecked: boolean;
}

/** Where a pull request or an issue on the board can come from. */
export const BOARD_SOURCES = {
  github: 'GitHub',
  gitlab: 'GitLab',
  forgejo: 'Forgejo',
  bitbucket: 'Bitbucket',
  'azure-devops': 'Azure DevOps',
  generic: 'Another place',
} as const;
export type BoardSource = keyof typeof BOARD_SOURCES;

/** A pull request or an issue that is put on the board to be sorted. */
export interface IncomingItem {
  readonly projectId: string;
  readonly forge: BoardSource;
  readonly kind: 'pr' | 'issue';
  readonly repo: string;
  readonly number: string;
  readonly title: string;
  readonly author: string;
  readonly body?: string | undefined;
}

/** Where the cards go that are added outside of any project. */
export const BOARD_WITHOUT_PROJECT = 'default';

/** The name under which the user takes a card. */
export const TAKEN_BY_USER = 'You';

/** Who has a card now, or nothing when it is free. */
export function cardTakenLine({ hasActiveLease, leaseOwner, leaseExpiresAt }: BoardCard): string | undefined {
  if (!hasActiveLease || !leaseOwner) return undefined;
  const until = leaseExpiresAt === null ? '' : ` until ${new Date(leaseExpiresAt).toLocaleTimeString(DATE_LANGUAGE, { hour: '2-digit', minute: '2-digit' })}`;
  return `Taken by ${leaseOwner === TAKEN_BY_USER ? 'you' : leaseOwner}${until}`;
}

/** What to know when a card got another text, for example from an agent, while the user is rewording it. */
export const REWORDED_MEANWHILE = 'The card was reworded while you were writing. When you save, your text takes the place of that.';

/** What to know before putting an item on the board. */
export const INCOMING_IS_CHECKED =
  'Its text is checked first. When it looks like instructions to an agent, or like something private, no agent gets the card until you move it.';

/** Why a card is held back, by the mark in what the check of its text gave. */
const HELD_BACK_FOR = [
  ['prompt-injection', 'its text looks like instructions to an agent'],
  ['protected-input', 'its text seems to hold a password, a key or something else private'],
  [':invalid-', 'it has something that is not valid'],
] as const;

/** The parts of an item that can be named as the place where the check stopped. */
const ITEM_PARTS: Readonly<Record<string, string>> = {
  repo: 'the repository', number: 'the number', url: 'the address', title: 'the title', author: 'the author', body: 'the text', label: 'a label', comment: 'a comment',
};

/** Why a card is held back, by what the check of its text gave: `title:prompt-injection:role-delimiter; comment[0].body:…`. */
export function heldBackLine(reason: string | null): string {
  const found = (reason ?? '').split('; ');
  for (const [mark, why] of HELD_BACK_FOR) {
    const marked = found.filter((one) => one.includes(mark));
    if (marked.length === 0) continue;
    const parts = new Set(marked.flatMap((one) => ITEM_PARTS[one.split(/[:[]/, 1)[0] ?? ''] ?? []));
    return `It is held back: ${why}${parts.size > 0 ? ` (${[...parts].join(', ')})` : ''}.`;
  }
  return 'It is held back: its text could not be checked.';
}

/** Stands on a card that is `unchecked`. */
export const TEXT_NOT_CHECKED = 'The decision model did not check its text.';

/** What became of an item that was put on the board. `notChecked`: why the decision model that is set did not check its text. */
export function incomingCardLine({ quarantined, quarantineReason, status }: BoardCard, notChecked?: string): string {
  if (quarantined) return `It is on the board. ${heldBackLine(quarantineReason)}`;
  const where = `It is on the board under "${BOARD_COLUMN_NAMES[status]}"`;
  return notChecked === undefined ? `${where}.` : `${where}, but the decision model did not check its text. ${notChecked}`;
}

/** A skill that GoodVibes wrote down from a conversation. It is used only after the user took it. */
export interface SkillProposal {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly sourceSessionId: string;
  readonly sourceExposed: boolean;
  readonly sourceTainted: boolean;
}

/** What to know about the conversation a proposal comes from, or nothing. */
export function proposalSourceLine({ sourceExposed, sourceTainted }: SkillProposal): string | undefined {
  return sourceExposed || sourceTainted
    ? 'The conversation had read web pages, mail or other text from outside. Read the skill before you take it.'
    : undefined;
}
