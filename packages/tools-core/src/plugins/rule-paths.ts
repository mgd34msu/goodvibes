/**
 * Compares the path of a call with the one a rule of a pack names. `config/prod.yml`, `./config/prod.yml`,
 * `src/../config/prod.yml`, the full path and a link to it are one file, so they give one answer.
 */

import { homedir } from 'node:os';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import { normalizeCandidatePath } from '@goodvibes/policy';
import { foldCase, isCaseInsensitivePlatform, isPathAtOrInside, resolvePathThroughSymlinks } from '@goodvibes/sandbox';

const homeFolder = (): string => process.env['HOME']?.trim() || homedir();
const withSlashes = (path: string): string => path.replaceAll('\\', '/');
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
  if (named === null) return { near: [written, posix.normalize(withSlashes(written))], full: [] };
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

/**
 * Whether what a rule says about a path fits it. `fits` compares one written form with one expected value.
 * `folders` are the session's own folder first, then the ones attached to it.
 */
export function pathFits(
  written: string,
  expected: unknown,
  folders: readonly string[],
  fits: (value: string, expected: unknown) => boolean,
): boolean {
  const { near, full } = formsOf(written, folders);

  const fitsNamed = (text: string, asExpected: (path: string) => unknown): boolean => {
    if (fits(written, asExpected(text))) return true;
    if (isFullPath(text)) {
      const named = resolve(text.replace(/^~(?=$|\/)/, homeFolder()));
      const wanted = new Set([named, followed(named)]);
      return full.some((path) => [...wanted].some((want) => fits(sameCase(path), asExpected(sameCase(want)))));
    }
    const named = posix.normalize(withSlashes(text));
    // `**/` also stands for no folder at all.
    const wanted = new Set([named, named.replaceAll('**/', '')]);
    return near.some((path) => [...wanted].some((want) => fits(sameCase(path), asExpected(sameCase(want)))));
  };

  const fitsRule = (rule: unknown): boolean => {
    if (Array.isArray(rule)) return rule.some(fitsRule);
    if (typeof rule === 'string') return fitsNamed(rule, (path) => path);
    if (rule && typeof rule === 'object') {
      const { regex, glob, includes, equals, not } = rule as Readonly<Record<string, unknown>>;
      if (typeof regex === 'string') return (/^\^?(?:\\?\/|~)/.test(regex) ? [...near, ...full] : near).some((path) => fits(path, rule));
      if (typeof glob === 'string') return fitsNamed(glob, (path) => ({ glob: path }));
      if (typeof includes === 'string') return (isFullPath(includes) ? [...near, ...full] : near).some((path) => fits(path, rule));
      if (typeof equals === 'string') return fitsNamed(equals, (path) => ({ equals: path }));
      if (not !== undefined) return !fitsRule(not);
    }
    return fits(written, rule);
  };
  return fitsRule(expected);
}
