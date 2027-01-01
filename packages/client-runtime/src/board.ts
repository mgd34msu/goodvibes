/** The board of a project and the skills that were proposed, from a client. What the service refuses is thrown. */
import { incomingCardLine, TAKEN_BY_USER, type BoardCard, type BoardColumn, type IncomingItem, type SkillProposal } from '@goodvibes/contracts/board';
import type { ProgramRpcCall } from './program-models.ts';

const CARDS_PER_CALL = 500;
/** How many cards are in progress at once is up to the user. Only agents have a cap. */
const USER_WIP_CAP = Number.MAX_SAFE_INTEGER;

/** What the user reads when an agent, or another app, was faster. The service names the card and its versions instead, for an agent. */
const OVERTAKEN: Readonly<Record<string, string>> = {
  VERSION_CONFLICT: 'The card was changed meanwhile, so this was not done. Look at it and try again.',
  NOT_FOUND: 'This card is not on the board any more.',
};

/** The changed card of an answer. */
function cardOf(answer: unknown): BoardCard {
  const { ok, card, code = '', message } = answer as { readonly ok: boolean; readonly card?: BoardCard; readonly code?: string; readonly message?: string };
  if (!ok || !card) throw new Error(OVERTAKEN[code] ?? message ?? 'The card did not change.');
  return card;
}

/** Every card of a project, or of all projects without one. */
export async function loadBoard(call: ProgramRpcCall, projectId?: string): Promise<readonly BoardCard[]> {
  const cards = new Map<string, BoardCard>();
  for (let offset = 0; ;) {
    const page = await call('kanban.cards.list', {
      ...(projectId ? { projectId } : {}), limit: CARDS_PER_CALL, offset,
    }) as { readonly cards: readonly BoardCard[]; readonly total: number };
    for (const card of page.cards) cards.set(card.id, card);
    offset += page.cards.length;
    if (page.cards.length === 0 || offset >= page.total) return [...cards.values()];
  }
}

export async function addBoardCard(
  call: ProgramRpcCall,
  card: { readonly projectId: string; readonly title: string; readonly description: string; readonly status: BoardColumn },
): Promise<BoardCard> {
  return await call('kanban.cards.create', { ...card, wipCap: USER_WIP_CAP }) as BoardCard;
}

/** Where a card goes is up to the user: also when someone has taken it, and when it was held back. */
export async function moveBoardCard(call: ProgramRpcCall, card: BoardCard, status: BoardColumn): Promise<BoardCard> {
  return cardOf(await call('kanban.cards.move', {
    cardId: card.id,
    expectedVersion: card.version,
    status,
    wipCap: USER_WIP_CAP,
    ...(card.hasActiveLease ? { forceLeaseOverride: true } : {}),
    ...(card.quarantined && status !== 'blocked' ? { allowQuarantinedOverride: true } : {}),
  }));
}

/** Rewords a card. `card` is as the user last saw it. */
export async function editBoardCard(call: ProgramRpcCall, card: BoardCard, text: { readonly title: string; readonly description: string }): Promise<BoardCard> {
  return cardOf(await call('kanban.cards.edit', { cardId: card.id, expectedVersion: card.version, ...text }));
}

export async function deleteBoardCard(call: ProgramRpcCall, card: BoardCard): Promise<void> {
  await call('kanban.cards.delete', { cardId: card.id });
}

/** Takes a card for a while. */
export async function takeBoardCard(call: ProgramRpcCall, card: BoardCard): Promise<BoardCard> {
  return cardOf(await call('kanban.cards.claim', {
    cardId: card.id, workerId: TAKEN_BY_USER, expectedVersion: card.version, wipCap: USER_WIP_CAP,
  }));
}

export async function giveBackBoardCard(call: ProgramRpcCall, card: BoardCard): Promise<BoardCard> {
  return cardOf(await call('kanban.cards.release', {
    cardId: card.id, expectedVersion: card.version, nextStatus: 'ready', force: true,
  }));
}

/**
 * What became of the item, and whether the decision model that is set failed to check it. `inOneLine` is for a line that can be
 * cut off: a failure stands first there. With the chat it is done in, that chat counts as having read the text.
 */
export async function putOnBoard(
  call: ProgramRpcCall, item: IncomingItem, sessionId?: string,
): Promise<{ readonly said: string; readonly inOneLine: string; readonly modelFailed: boolean }> {
  const { card, notChecked } = await call('kanban.triage.ingest', { ...item, ...(sessionId ? { sessionId } : {}) }) as {
    readonly card: BoardCard; readonly notChecked?: string;
  };
  const said = incomingCardLine(card, notChecked);
  return notChecked === undefined
    ? { said, inOneLine: said, modelFailed: false }
    : { said, inOneLine: `The decision model did not check the new card. ${notChecked}`, modelFailed: true };
}

/** The proposals that were neither taken nor turned down, the newest first. */
export async function loadSkillProposals(
  call: ProgramRpcCall,
  { limit, offset }: { readonly limit: number; readonly offset: number },
): Promise<{ readonly items: readonly SkillProposal[]; readonly total: number }> {
  const { proposals, total } = await call('skills.proposals.list', { status: 'proposed', limit, offset }) as {
    readonly proposals: readonly SkillProposal[]; readonly total: number;
  };
  return { items: proposals, total };
}

/** The answer is what the skill is called: one that was there already keeps its name, and this one gets a number. */
export async function takeSkillProposal(call: ProgramRpcCall, proposalId: string): Promise<string> {
  const { skill } = await call('skills.promoteProposal', { proposalId, approveAndEnable: true }) as { readonly skill: { readonly name: string } };
  return skill.name;
}

export async function rejectSkillProposal(call: ProgramRpcCall, proposalId: string, reason?: string): Promise<void> {
  await call('skills.rejectProposal', { proposalId, ...(reason ? { reason } : {}) });
}
