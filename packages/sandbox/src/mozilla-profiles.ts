/**
 * Commands get another folder for the profiles of Firefox, by variables (see `browserHome`). Every program made from it heeds them,
 * such as Thunderbird, whose own profiles are open to commands. A list in that folder leads these programs to theirs. Firefox takes
 * none of them: it only takes one over that it has started itself, and otherwise makes itself a new one.
 */
import { closeSync, lstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { openFolder, TO_READ, writeBeside, type HeldFolder } from './folder-handle.ts';
import { resolveRealOrParent } from './paths.ts';

/** In the home folder, where these programs keep their profiles. */
const FOLDERS: readonly string[] = process.platform === 'darwin'
  ? ['Library/Thunderbird', ...['LibreWolf', 'zen', 'Floorp', 'Waterfox'].map((name) => `Library/Application Support/${name}`)]
  : ['thunderbird', 'librewolf', 'zen', 'floorp', 'waterfox'].flatMap((name) => [`.${name}`, `.config/${name}`]);
const LIST = 'profiles.ini';

type Values = Readonly<Record<string, string>>;

/** The parts of such a list. The ones about a profile are called `Profile` with a number, and stand without a gap. */
function partsOf(text: string): readonly (readonly [name: string, values: Values])[] {
  const parts: [string, Record<string, string>][] = [];
  for (const line of text.split(/\r?\n/)) {
    const cut = line.indexOf('=');
    if (/^\[.+\]$/.test(line)) parts.push([line.slice(1, -1), {}]);
    else if (cut > 0) Object.assign(parts.at(-1)?.[1] ?? {}, { [line.slice(0, cut)]: line.slice(cut + 1) });
  }
  return parts;
}

const isProfile = (name: string): boolean => /^Profile\d+$/.test(name);

/** What the list in `folder` says, for one that lies elsewhere. Which profile is meant is told by the program that has one, not for all. */
function fromElsewhere(folder: string, text: string): ReturnType<typeof partsOf> {
  const whole = (path = ''): string => (isAbsolute(path) ? path : join(folder, path));
  return partsOf(text).flatMap(([name, { Name = '', Path, Default, Locked = '1' }]): [name: string, values: Values][] => {
    if (isProfile(name)) return Path === undefined ? [] : [[name, { Name, IsRelative: '0', Path: whole(Path) }]];
    return name.startsWith('Install') && Default !== undefined ? [[name, { Default: whole(Default), Locked }]] : [];
  });
}

function textIn(folder: HeldFolder): string {
  try {
    const file = folder.open(LIST, TO_READ);
    try {
      return readFileSync(file, 'utf8');
    } finally {
      closeSync(file);
    }
  } catch {
    return '';
  }
}

const changedAt = (path: string): number | undefined => lstatSync(path, { throwIfNoEntry: false })?.mtimeMs;

/**
 * For just before a command starts whose variables name `names` in its temporary folder, which is `tmp` here: lists the profiles of the
 * person there. What Firefox has written there stays.
 */
export function listOwnProfiles(home: string, tmp: string, names: readonly string[]): void {
  try {
    const own = FOLDERS.map((name) => join(home, name)).flatMap((folder) => {
      const at = changedAt(join(folder, LIST));
      return at === undefined ? [] : [{ folder, at }];
    });
    const last = changedAt(join(tmp, ...names, LIST));
    if (own.length === 0 || (last !== undefined && own.every(({ at }) => at < last))) return;
    const listed = own.flatMap(({ folder }) => fromElsewhere(folder, readFileSync(join(folder, LIST), 'utf8')));
    const places = new Set(listed.map(([, { Path, Default }]) => Path ?? Default));
    const isOfPerson = (place = ''): boolean => places.has(place) || own.some(({ folder }) => place.startsWith(`${folder}/`));
    const opened = [openFolder(resolveRealOrParent(tmp))];
    try {
      for (const name of names) opened.push(opened.at(-1)!.folder(name, 'make', 0o700));
      const folder = opened.at(-1)!;
      const all = [...partsOf(textIn(folder)).filter(([, { Path, Default }]) => !isOfPerson(Path ?? Default)), ...listed];
      let count = 0;
      const parts = [
        ...all.flatMap(([name, values]) => (isProfile(name) ? [[`Profile${count++}`, values] as const] : [])),
        ...all.filter(([name]) => !isProfile(name)),
        ...(all.some(([name]) => name === 'General') ? [] : [['General', { StartWithLastProfile: '1', Version: '2' }] as const]),
      ];
      const text = parts.map(([name, values]) => `[${name}]\n${Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join('')}`).join('\n');
      folder.rename(writeBeside(folder, LIST, { bytes: Buffer.from(text), mode: 0o600, isSynced: false }, folder), LIST);
    } finally {
      for (const folder of opened.reverse()) folder.close();
    }
  } catch {
    // Then they make themselves a new profile there.
  }
}
