/**
 * What stands in the field of a request for a secret, so that it is still there after a look at another chat. It is
 * kept in memory only, and no longer than the request waits.
 */
export interface SecretDraft {
  readonly value: string;
  readonly saveToVault: boolean;
  readonly vaultKey: string;
}

const EMPTY: SecretDraft = { value: '', saveToVault: false, vaultKey: '' };
const drafts = new Map<string, { readonly hostId: string; readonly draft: SecretDraft }>();

export const secretDraftOf = (promptId: string): SecretDraft => drafts.get(promptId)?.draft ?? EMPTY;

export function keepSecretDraft(hostId: string, promptId: string, draft: SecretDraft): void {
  drafts.set(promptId, { hostId, draft });
}

/** Forgets what was typed for requests of this computer that no longer wait. */
export function forgetEndedSecretDrafts(hostId: string, waiting: readonly { readonly id: string }[]): void {
  for (const [promptId, kept] of drafts) {
    if (kept.hostId === hostId && !waiting.some((prompt) => prompt.id === promptId)) drafts.delete(promptId);
  }
}
