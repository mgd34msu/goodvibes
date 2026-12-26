/** A search as plain data, for a program on another computer that finds the same there as the search here does. */
import type { SearchPattern } from '@goodvibes/sandbox';
import { filesIn, filesLike, IGNORE_DIRS, pathPattern, patternOfFiles, UNNAMED_AT_MOST, type PathPattern, type Step, type WhatIsNamed } from './file-walk.ts';
import { IGNORE_LISTS, LETTER_CLASSES, LONGEST_LIST } from './ignored-files.ts';
import type { NamePart } from './name-pattern.ts';
import { bytesOf, compiledPattern, TOLD_BY_BYTES } from './search-in-file.ts';
import { COUNTED_ON_MS, FILES_AT_ONCE, MATCHES_AT_ONCE, SAID_AFTER_MS, type GlobInput, type GrepInput } from './search-tools.ts';
import { SENSITIVE_NAMES } from './sensitive-files.ts';
import { MOST_FOUND_BYTES, NAMED_OTHERS, SHORT_LINE, SHOWN_BEFORE } from './text-search.ts';

/** What goes for every search. */
export const SEARCH_RULES = {
  ignoredFolders: [...IGNORE_DIRS],
  ignoreLists: IGNORE_LISTS,
  longestList: LONGEST_LIST,
  letterClasses: LETTER_CLASSES,
  sensitive: SENSITIVE_NAMES,
  toldByBytes: TOLD_BY_BYTES,
  mostUnnamed: UNNAMED_AT_MOST,
  mostFoundBytes: MOST_FOUND_BYTES,
  mostOthers: NAMED_OTHERS,
  shortLine: SHORT_LINE,
  shownBefore: SHOWN_BEFORE,
  countedOnMs: COUNTED_ON_MS,
  saidAfterMs: SAID_AFTER_MS,
} as const;

type StepAsData = Pick<Step, 'isAny' | 'name' | 'isHidden'> & { readonly like?: readonly NamePart[] | undefined };

/** The steps of each alternative. */
const asData = (pattern: PathPattern): ReadonlyArray<readonly StepAsData[]> => pattern.map((first) => {
  const steps: StepAsData[] = [];
  for (let at: Step | undefined = first; at; at = at.next) steps.push({ isAny: at.isAny, name: at.name, like: at.like?.parts, isHidden: at.isHidden });
  return steps;
});

interface SearchAsData {
  readonly offset: number;
  readonly most: number;
  readonly files: ReturnType<typeof asData>;
  readonly notFiles?: ReturnType<typeof asData> | undefined;
}

export function globAsData({ pattern, offset = 0, maxResults = FILES_AT_ONCE }: GlobInput): SearchAsData {
  const { wanted, excluded } = patternOfFiles(pattern);
  return { offset, most: maxResults, files: asData(wanted), notFiles: excluded && asData(excluded) };
}

interface NamedFiles {
  readonly files: ReturnType<typeof asData>;
  readonly named: WhatIsNamed;
}

export interface GrepAsData extends SearchAsData, NamedFiles {
  /** Instead of both, when there is a folder of that name. */
  readonly inFolder?: NamedFiles | undefined;
  /** The bytes in base64. */
  readonly text?: { readonly inUtf8: string; readonly inOneByteEach?: string | undefined } | undefined;
  readonly pattern?: SearchPattern | undefined;
}

/** Throws with what is wrong with the pattern. */
export function grepAsData({ query, regex, glob, offset = 0, maxMatches = MATCHES_AT_ONCE }: GrepInput): GrepAsData {
  const { wanted, excluded } = patternOfFiles(glob ?? '**', true);
  const inFolder = glob === undefined || excluded ? undefined : filesIn(glob);
  const { inUtf8, inOneByteEach } = bytesOf(query);
  return {
    offset,
    most: maxMatches,
    files: asData(wanted),
    named: filesLike(glob).named,
    inFolder: inFolder?.glob === undefined ? undefined : { files: asData(pathPattern(inFolder.glob, true)), named: inFolder.named },
    notFiles: excluded && asData(excluded),
    ...(regex
      ? { pattern: compiledPattern(query) }
      : { text: { inUtf8: inUtf8.toString('base64'), inOneByteEach: inOneByteEach?.toString('base64') } }),
  };
}
