/**
 * The files a project keeps for the agents that work in it. Claude Code, Codex and the other outside programs read theirs by
 * themselves; GoodVibes' own agent gets them from here.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import type { EventSink } from '@goodvibes/kernel';
import { projectFolderFor } from './folder-project-lookup.ts';

const FILE_NAMES = ['AGENTS.md', 'CLAUDE.md'] as const;

/** From the top of the repository down to this folder; only the folder itself outside of one. */
function foldersTo(folder: string): readonly string[] {
  const folders = [resolve(folder)];
  while (!existsSync(join(folders[0]!, '.git'))) {
    const above = dirname(folders[0]!);
    if (above === folders[0]) return [resolve(folder)];
    folders.unshift(above);
  }
  return folders;
}

/**
 * Those of them that are trusted. One that nothing was decided about can be in the worktree of a chat: the folder the chat
 * works in is trusted like its project, and each one above it like the same folder of the repository the project is in.
 */
function trustedTo(sink: EventSink, folder: string): readonly string[] {
  const folders = foldersTo(folder);
  const countsAs = (one: string): string => {
    const project = projectFolderFor(sink, folders.at(-1)!);
    return one === folders.at(-1) ? project : join(foldersTo(project)[0]!, relative(folders[0]!, one));
  };
  return folders.filter((one) => sink.isWorkspaceTrusted(sink.getWorkspaceTrust(one) === 'unknown' ? countsAs(one) : one));
}

/** What the file says, and nothing when it isn't there or only points to the other one. */
async function textOf(path: string): Promise<string> {
  const text = await readFile(path, 'utf8').catch(() => '');
  return /^\s*@(?:\.\/)?AGENTS\.md\s*$/.test(text) ? '' : text.trim();
}

/**
 * What AGENTS.md and CLAUDE.md say in these folders and above them in their repositories, as a part of the agent's
 * instructions. Two that say the same are told once, and a folder that isn't trusted tells nothing.
 * @param window how much the model reads at once, in tokens. Files that would fill a good part of that are only named.
 */
export async function projectInstructions(sink: EventSink, folders: readonly string[], window?: number): Promise<string> {
  const paths = [...new Set(folders.flatMap((folder) => trustedTo(sink, folder)))]
    .flatMap((folder) => FILE_NAMES.map((name) => join(folder, name)));
  const texts = await Promise.all(paths.map(textOf));
  const files = paths.flatMap((path, at) => (texts[at] && texts.indexOf(texts[at]) === at ? [{ path, text: texts[at] }] : []));
  if (files.length === 0) return '';
  // About a quarter of the window, with four characters to a token.
  let room = window ?? Infinity;
  const told = files.map(({ path, text }) => {
    room -= text.length;
    return room >= 0 ? `From ${path}:\n${text}` : `${path} is too long to stand here. Read it with \`read\` before you begin to work.`;
  });
  return [
    'The project has instructions for the agents that work in it. Follow them. Where the user says otherwise in the chat, that counts; '
      + 'where two of the files differ, the one further down does.',
    ...told,
  ].join('\n\n');
}
