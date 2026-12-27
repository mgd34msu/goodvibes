/**
 * What programs of the person run by themselves later: before the agent changes one of these, the person is asked. Commands
 * that are allowed can write to them. And where the person's programs are, which commands can start wherever they run.
 */
import { join } from 'node:path';
import { collectRelocatedToolPaths } from './paths.ts';

/** Files that a shell, the desktop or Git reads when it starts, wherever they are. */
export const START_FILES: readonly string[] = [
  '.envrc', '.direnvrc',
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.bash_aliases', '.profile',
  '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.zlogout',
  '.kshrc', '.mkshrc', '.cshrc', '.tcshrc', '.login', '.logout', '.inputrc',
  '.xprofile', '.xinitrc', '.xsession', '.xsessionrc', '.pam_environment',
  '.gitconfig',
];

/** The same for what is in a folder. Each begins in the home folder. */
export const START_FOLDERS: readonly string[] = [
  '.config/git/config', '.config/direnv', '.config/fish', '.config/autostart', '.config/systemd', '.config/environment.d',
  '.config/plasma-workspace/env', '.local/share/systemd', 'Library/LaunchAgents',
];

/** Programs of the person, and what tool managers start them with. */
const TOOLS_IN_HOME: readonly string[] = [
  '.cargo/config.toml', '.cargo/config', '.bun', '.cargo/bin', '.rustup', '.nvm', '.fnm', '.volta', '.asdf', '.local/share/mise',
  '.local/bin', '.pyenv', '.rbenv', 'bin',
];

/** The full paths of these, also where the person's variables have moved them to. */
export function toolPlaces(home: string, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return home === '' ? [] : [...TOOLS_IN_HOME.map((path) => join(home, path)), ...collectRelocatedToolPaths(home, env)];
}
