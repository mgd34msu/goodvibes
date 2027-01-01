/** What GoodVibes' own agent is told with each message: the time, and the branch its folder is on. */
import { userTimeZone } from '@goodvibes/contracts';
import { branchHere } from '@goodvibes/vcs-git';

/** It goes with the message and not into the instructions, where each change would have a provider read the whole chat anew. */
export function dateAndBranch(folder: string, profileZone: string | undefined, at = new Date()): string {
  const timeZone = userTimeZone(profileZone);
  const time = at.toLocaleString('en-US', { timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const branch = branchHere(folder);
  return `[Now] ${time} (${timeZone})${branch ? `, Git branch \`${branch}\`` : ''}`;
}
