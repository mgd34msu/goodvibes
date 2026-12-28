/**
 * Compares the path of a call with the one a rule of a pack names. `config/prod.yml`, `./config/prod.yml`,
 * `src/../config/prod.yml`, the full path and a link to it are one file, so they give one answer.
 */

import { homedir } from 'node:os';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import { normalizeCandidatePath } from '@goodvibes/policy';
import { foldCase, isCaseInsensitivePlatform, isPathAtOrInside, isWindowsStylePath, resolvePathThroughSymlinks, withSlashes } from '@goodvibes/sandbox';

const homeFolder = (): string => process.env['HOME']?.trim() || homedir();
/** A rule can be written on Windows, whatever computer it counts on. */
const slashesOfRule = (text: string): string => text.replaceAll('\\', '/');
/** The path of a call in slashes. Everywhere but on Windows a name can hold a backslash: `src\pay.ts` is one file then. */
export const slashesOfCall = (path: string): string => (isWindowsStylePath(path) ? path.replaceAll('\\', '/') : withSlashes(path));
const sameCase = (path: string): string => (isCaseInsensitivePlatform() ? foldCase(path) : path);

function followed(path: string): string {
  try {
    return resolvePathThroughSymlinks(path);
  } catch {
    return path;
  }
}

interface PathForms {
  /** From the session's folder or one attached to it, and as the call has it. */
  readonly near: readonly string[];
  /** The full path, also with links followed. */
  readonly full: readonly string[];
}

function formsOf(written: string, folders: readonly string[]): PathForms {
  const named = folders[0] !== undefined || isAbsolute(written)
    ? normalizeCandidatePath(written, folders[0] ?? '/', homeFolder())
    : null;
  if (named === null) return { near: [written, posix.normalize(slashesOfCall(written))], full: [] };
  const near = new Set([written]);
  const full = new Set([named, followed(named)]);
  for (const path of full) {
    let isInside = false;
    for (const folder of folders) {
      for (const root of new Set([resolve(folder), followed(folder)])) {
        if (!isPathAtOrInside(path, root)) continue;
        isInside = true;
        const fromRoot = relative(root, path);
        if (fromRoot) near.add(withSlashes(fromRoot));
      }
    }
    if (!isInside) near.add(path);
  }
  return { near: [...near], full: [...full] };
}

/** A path as the call has it, and as it is called from the folders of the session. */
export const nearForms = (written: string, folders: readonly string[]): readonly string[] => formsOf(written, folders).near;

/** Whether a rule's text begins at the root or the home folder; any other is about a path in the project. */
const isFullPath = (text: string): boolean => text.startsWith('~') || isAbsolute(text);

/** Whether something fits, found out in steps: the texts it is asked of can be of any length. */
export type FitSteps = Generator<void, boolean>;

export function* someFits<T>(items: Iterable<T>, fits: (item: T) => FitSteps): FitSteps {
  for (const item of items) if (yield* fits(item)) return true;
  return false;
}

/**
 * Whether what a rule says about a path fits it. `fits` compares one written form with one expected value.
 * `folders` are the session's own folder first, then the ones attached to it.
 */
export function pathFits(
  written: string,
  expected: unknown,
  folders: readonly string[],
  fits: (value: string, expected: unknown) => FitSteps,
): FitSteps {
  const { near, full } = formsOf(written, folders);

  const fitsOne = (paths: readonly string[], wanted: ReadonlySet<string>, asExpected: (path: string) => unknown): FitSteps =>
    someFits(paths, (path) => someFits(wanted, (want) => fits(sameCase(path), asExpected(sameCase(want)))));

  function* fitsNamed(text: string, asExpected: (path: string) => unknown): FitSteps {
    if (yield* fits(written, asExpected(text))) return true;
    if (isFullPath(text)) {
      const named = resolve(text.replace(/^~(?=$|\/)/, homeFolder()));
      return yield* fitsOne(full, new Set([named, followed(named)]), asExpected);
    }
    const named = posix.normalize(slashesOfRule(text));
    // `**/` also stands for no folder at all.
    return yield* fitsOne(near, new Set([named, named.replaceAll('**/', '')]), asExpected);
  }

  function* fitsRule(rule: unknown): FitSteps {
    if (Array.isArray(rule)) return yield* someFits(rule, fitsRule);
    if (typeof rule === 'string') return yield* fitsNamed(rule, (path) => path);
    if (rule && typeof rule === 'object') {
      const { regex, glob, includes, equals, not } = rule as Readonly<Record<string, unknown>>;
      const fitsIt = (path: string): FitSteps => fits(path, rule);
      if (typeof regex === 'string') return yield* someFits(/^\^?(?:\\?\/|~)/.test(regex) ? [...near, ...full] : near, fitsIt);
      if (typeof glob === 'string') return yield* fitsNamed(glob, (path) => ({ glob: path }));
      if (typeof includes === 'string') return yield* someFits(isFullPath(includes) ? [...near, ...full] : near, fitsIt);
      if (typeof equals === 'string') return yield* fitsNamed(equals, (path) => ({ equals: path }));
      if (not !== undefined) return !(yield* fitsRule(not));
    }
    return yield* fits(written, rule);
  }
  return fitsRule(expected);
}
