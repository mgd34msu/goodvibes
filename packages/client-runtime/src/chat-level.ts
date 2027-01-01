/** The level a chat runs at, and what to say after one was picked in it. */
import { autonomyLevelToPermissionMode, type AutonomyLevel, type PermissionMode, type SessionRecord } from '@goodvibes/contracts';

interface GeneralLevel {
  readonly autonomyLevel: AutonomyLevel;
  readonly permissionMode: PermissionMode;
}

type Chat = Pick<SessionRecord, 'autonomyLevel'> | undefined;

/** Its own level, or the general one when it has none. */
export const levelOfChat = (general: Pick<GeneralLevel, 'autonomyLevel'>, chat: Chat): AutonomyLevel => chat?.autonomyLevel ?? general.autonomyLevel;

/** For what a level counts that is picked there. */
export const levelCountsFor = (isOfChat: boolean): string =>
  (isOfChat ? 'It counts only for this chat, which has a level of its own.' : 'It counts for every chat without a level of its own.');

export const modeOfChat = (general: Pick<GeneralLevel, 'permissionMode'>, chat: Chat): PermissionMode =>
  (chat?.autonomyLevel ? autonomyLevelToPermissionMode(chat.autonomyLevel) : general.permissionMode);

/** What `autonomy.set` and `permissions.setMode` answer for the chat a level was picked in. */
export interface LevelPicked {
  readonly isOfChat?: boolean;
  readonly chatLevel?: AutonomyLevel;
}

/** "Autonomy", or "Autonomy of this chat" when only that one has the level now. */
export const ofThisChat = (what: string, answer: LevelPicked | null | undefined): string => (answer?.isOfChat ? `${what} of this chat` : what);

/** Said when the chat runs at less than what was picked in it. */
export const heldLevelText = (level: AutonomyLevel, answer: LevelPicked | null | undefined): string =>
  (answer?.chatLevel && answer.chatLevel !== level ? `. This chat stays at ${answer.chatLevel}, the most it may have` : '');
