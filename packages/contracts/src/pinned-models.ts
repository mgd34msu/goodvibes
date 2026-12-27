/** The models that stand above the others in the list of models, the same in every app. */
export interface PinnedModels {
  /** The one that was pinned last comes first. */
  readonly pinned: readonly string[];
  /** Those that were chosen last for a chat, the newest first. One of them can be pinned too. */
  readonly recent: readonly string[];
}
