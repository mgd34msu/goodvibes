/** What every call that puts files back answers about the files it did not touch although something is known of them. */
export interface RestoreAnswer {
  /** Repositories inside the project, and files in them. */
  readonly leftAlone?: readonly string[] | undefined;
  /** What the checkpoint does not hold and that can have been there all the same. */
  readonly notRemoved?: readonly string[] | undefined;
  /** What no checkpoint holds, because GoodVibes can't read it or commands must not. */
  readonly unreadable?: readonly string[] | undefined;
  /** The other folders of the chat whose checkpoint Git no longer has. */
  readonly gone?: readonly string[] | undefined;
  /** The folders of the chat that the checkpoint doesn't hold. */
  readonly notHeld?: readonly string[] | undefined;
  /** The folders it holds that the chat doesn't work in any more. */
  readonly notOfChat?: readonly string[] | undefined;
  /** All folders that went back, when there are several. */
  readonly restoredRepos?: readonly string[] | undefined;
  /** Why only the files went back and not the chat, in a sentence without its period. */
  readonly onlyFiles?: string | undefined;
  readonly removedMessages?: number | undefined;
  /** Those the chat no longer shows either, which another of its branches goes through. */
  readonly keptMessages?: number | undefined;
}

const inWords = (count: number): string => `${count} ${count === 1 ? 'message' : 'messages'}`;

/** What is said once the files of a checkpoint are back, and the chat with them, in sentences without the last period. */
export function describeWayBack(label: string, res: RestoreAnswer): string {
  const { removedMessages = 0, keptMessages = 0, restoredRepos = [] } = res;
  const chat = [
    ...(removedMessages > 0 ? [`${inWords(removedMessages)} from after it ${removedMessages === 1 ? 'is' : 'are'} gone`] : []),
    ...(keptMessages > 0 ? [`${inWords(keptMessages)} from after it ${keptMessages === 1 ? 'is' : 'are'} only in another branch now`] : []),
  ].join(', and ');
  return [
    `The files ${chat ? 'and the chat ' : ''}are as they were at “${label}”${chat ? `: ${chat}` : ''}`,
    ...(restoredRepos.length > 1 ? [`Folders that went back: ${named(restoredRepos)}`] : []),
    describeLeftAlone(res),
  ].filter(Boolean).join('. ');
}

const named = (paths: readonly string[]): string =>
  `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;

/** What is answered when the user keeps a checkpoint, beside the checkpoint of the folder that was asked for. */
export interface KeptAnswer {
  /** All folders it holds, when there are several. */
  readonly folders?: readonly string[] | undefined;
  /** The folders of the chat that it doesn't hold. A device with limited rights isn't told why. */
  readonly notHeld?: readonly { readonly folder: string; readonly why?: string | undefined }[] | undefined;
}

/** Says what a checkpoint that was kept holds, in sentences without the last period. Empty for the one folder of the chat. */
export function describeKept({ folders = [], notHeld = [] }: KeptAnswer): string {
  return [
    ...(folders.length > 0 ? [`It holds the files in ${named(folders)}`] : []),
    ...(notHeld.length > 0 ? [`Not in it: ${named(notHeld.map(({ folder, why }) => `${folder}${why ? ` (${why.replace(/\.$/, '')})` : ''}`))}`] : []),
  ].join('. ');
}

/** Says what a rewind left alone, and why. Empty for nothing. */
export function describeLeftAlone({
  leftAlone = [], notRemoved = [], unreadable = [], gone = [], notHeld = [], notOfChat = [], onlyFiles,
}: RestoreAnswer = {}): string {
  return [
    ...(onlyFiles ? [onlyFiles] : []),
    ...(gone.length > 0 ? [`Left as they are, since Git no longer has their checkpoint: ${named(gone)}`] : []),
    ...(notHeld.length > 0 ? [`Left as they are, since the checkpoint doesn't hold them: ${named(notHeld)}`] : []),
    ...(notOfChat.length > 0 ? [`Left as they are, since the chat doesn't work in them any more: ${named(notOfChat)}`] : []),
    ...(unreadable.length > 0 ? [`Left as they are, since GoodVibes can't read them or commands must not: ${named(unreadable)}`] : []),
    ...(leftAlone.length > 0 ? [`Left alone, as part of another repository: ${named(leftAlone)}`] : []),
    ...(notRemoved.length > 0 ? [`Not removed, since the checkpoint can't tell whether they were there: ${named(notRemoved)}`] : []),
  ].join('. ');
}
