/**
 * Why a command needs a look, as it stands on the card and in the refusal that the agent gets.
 * Each sentence names the spot and the command it is about. A path stands alone between its quotation marks:
 * `reachesProductPastGate` looks for it there when nobody can tell where it leads.
 */

/** What `xargs` and the like add to a command stands nowhere in it, so the spot is empty. */
const isGiven = (spot: string): boolean => spot.trim() === '';

/** Something with a variable, a pattern or the output of another command in it. */
export const onlyWhenRun = (spot: string, command?: string): string => (isGiven(spot)
  ? `What ${command === undefined ? 'it' : `"${command}"`} is given is only known when it runs.`
  : `What "${spot}" stands for${command === undefined ? '' : ` in "${command}"`} is only known when it runs.`);

export const valueOnlyWhenRun = (option: string, command: string): string => (
  `What comes after "${option}" in "${command}" is only known when it runs.`);

export const cantTell = (spot: string, command: string): string => (
  `GoodVibes can't tell what ${isGiven(spot) ? `"${command}" is given` : `"${spot}" does in "${command}"`}.`);

export const hasNothing = (option: string, command: string): string => `"${option}" in "${command}" has nothing after it.`;

export const isNotClosed = (text: string): string => `"${text}" has a bracket or a quotation mark that isn't closed.`;

export const isTooMuch = (text: string): string => `"${text}" stands for more than can be checked.`;

export const NESTED_TOO_DEEP = 'It has too many commands inside each other.';
export const DOES_TOO_MUCH = 'It does more than can be checked.';
export const isTooBig = (file: string): string => `"${file}" is too big to be checked.`;

export const doesOnlyWhenRun = (command: string): string => `What "${command}" does is only known when it runs.`;

/** After a change to the folders in which programs are looked for. */
export const foundElsewhere = (command: string): string => (
  `Which "${command}" is meant is only known when it runs, because "PATH" is changed before it.`);

/** A setting of the shell for names with a pattern in them. */
export const readsPatternsOtherwise = (setting: string): string => `"${setting}" changes which files a pattern such as "*" stands for.`;

export const runsOther = (spot: string, command: string): string => `"${spot}" in "${command}" runs another program.`;

export const usesMore = (spot: string, command: string): string => (
  `${isGiven(spot) ? `What "${command}" is given` : `"${spot}" in "${command}"`} can start other programs or use other files.`);

export const runsUncheckedCode = (spot: string, command: string): string => (
  `"${spot}" in "${command}" runs code that can't be checked.`);

export const runsOutsideSandbox = (spot: string, command: string): string => (
  `"${spot}" in "${command}" runs code that can't be checked, and outside the sandbox.`);

export const nothingToRun = (command: string): string => `"${command}" is given nothing to run.`;

/** A script written into the command itself. */
export const scriptOnlyWhenRun = (command: string): string => `The script given to "${command}" is only known when it runs.`;

export const scriptUsesMore = (command: string): string => (
  `The script given to "${command}" can start other programs or use other files.`);

export const stopsEarly = (text: string): string => `"${text}" stops in the middle, so it can't be checked.`;

export const scriptStopsEarly = (command: string): string => (
  `The script given to "${command}" stops in the middle, so it can't be checked.`);

/** File names from a list, addresses from a settings file, a project in another folder. */
export const worksFromElsewhere = (spot: string, command: string): string => (
  `"${command}" takes what it works on from elsewhere ("${spot}"), and that can't be checked.`);

/** Code or commands from a pipe. */
export const runsFromElsewhere = (command: string, spot?: string): string => (
  `"${command}" takes what it runs from elsewhere${spot === undefined ? '' : ` ("${spot}")`}, and that can't be checked.`);

export const fileUnchecked = (file: string, command?: string): string => (isGiven(file)
  ? `What ${command === undefined ? 'it' : `"${command}"`} is given to run can't be checked.`
  : `"${file}"${command === undefined ? '' : `, which "${command}" runs,`} can't be checked.`);

export const fileChangedBefore = (file: string): string => `"${file}" is changed by the same command before it runs.`;

export const fileMayChangeBefore = (file: string): string => `"${file}" may be changed by the same command before it runs.`;

export const leadsHome = (spot: string, command?: string): string => (
  `"${spot}"${command === undefined ? '' : ` in "${command}"`} leads into GoodVibes' own folder or has it inside.`);

export const leadsNowhereKnown = (spot: string): string => `Nobody can tell where "${spot}" leads.`;

/** The path that an option takes: none is there, only running it shows which one, or it leads into GoodVibes' own folder. */
export const pathOf = (option: string, path: string | undefined, built: boolean | undefined, command: string): string => {
  if (!path) return hasNothing(option, command);
  return built ? onlyWhenRun(path, command) : leadsHome(path, command);
};

export const worksInHome = (folder: string): string => `It works in GoodVibes' own folder ("${folder}").`;

export const changesVariables = (spot: string, command?: string): string => (
  `"${spot}"${command === undefined ? '' : ` in "${command}"`} can change which programs run or which files they use.`);

export const takesVariablesAway = (spot: string, command: string): string => (
  `"${spot}" in "${command}" takes away variables that say where files lie.`);

/** After a change to a folder that only running it shows. */
export const folderUnknown = (spot: string): string => `In which folder "${spot}" lies is only known when it runs.`;

export const worksInUnknownFolder = (command: string): string => `In which folder "${command}" works is only known when it runs.`;

export const USES_GIT_HOOKS = 'It uses something in ".git/hooks", and Git runs what is in there by itself.';

export const writesUnknown = (command: string): string => `Where "${command}" writes to is only known when it runs.`;

export const namedByServer = (spot: string, command: string): string => (
  `"${spot}" in "${command}" lets the server choose which files it writes.`);

export const runsUnseen = (command: string): string => `"${command}" can run commands that GoodVibes doesn't see.`;

export const reachesThisComputer = (spot: string, command: string): string => (
  `"${command}" connects to this computer itself ("${spot}").`);

export const opensContainer = (spot: string): string => `"${spot}" gives the container access to this computer itself.`;

export const givesContainerFolder = (spot: string): string => `"${spot}" gives the container a folder of this computer.`;

export const givesContainerFromFile = (command: string): string => (
  `"${command}" can give a container folders of this computer, and which ones is written in a file.`);

/** Of a walk through a command that left something unread. */
export const whyUnread = (walked: {
  readonly tooDeep: boolean; readonly scriptTooLarge: boolean; readonly unreadReasons: readonly string[];
}): string => {
  const reason = walked.tooDeep ? NESTED_TOO_DEEP : walked.scriptTooLarge ? 'The script it runs is too big.' : walked.unreadReasons[0];
  return `Part of this command could not be read.${reason === undefined ? '' : ` ${reason}`}`;
};
