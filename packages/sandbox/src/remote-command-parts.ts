import { basename } from 'node:path';

/** Programs that let others run on another computer or in a container. A path is another place there than here. */
const ELSEWHERE = new Set((
  'ssh mosh sshpass scp sftp docker docker-compose podman podman-compose nerdctl buildah kubectl oc crictl lxc incus distrobox toolbox '
  + 'flatpak vagrant multipass limactl apptainer singularity chroot systemd-nspawn adb ansible ansible-playbook'
).split(' '));

/** Programs and words of the shell that start here what stands behind them. */
const STARTING = new Set('sudo env exec command nohup nice time timeout setsid stdbuf xargs eval do then else if while until !'.split(' '));

/** Whether a part of a command, such as `X=1 timeout 60 ssh host ls`, runs something elsewhere. */
function runsElsewhere(part: string): boolean {
  const words = part.trim().split(/\s+/);
  const first = words.findIndex((word) => !STARTING.has(basename(word)) && !/^(?:\w+=|-|\d)/.test(word));
  // A single word in quotation marks can be a path that ends with such a name.
  if (first < 0 || first === words.length - 1) return false;
  const program = basename(words[first] ?? '');
  // It copies here as well.
  return program === 'rsync' ? words.some((word) => /^[\w.@[\]-]+:/.test(word)) : ELSEWHERE.has(program);
}

/**
 * What of a command runs on another computer or in a container: a part of it, or all that says anything itself. That is found
 * from how it is written, so for a script that calls `ssh` it is nothing.
 */
export function partsElsewhere(command: string): 'none' | 'some' | 'all' {
  // Around a single word, quotation marks change nothing.
  const text = command.replace(/[<>]&|&>|>\|/g, ' ').replace(/'([^\s'"`;&|(){}<>$\\]+)'|"([^\s'"`;&|(){}<>$\\]+)"/g, '$1$2');
  // What stands in quotation marks can be a command as well, as in `bash -c "ssh host ls"`.
  if (!text.split(/[;&|(){}`\n'"]/).some(runsElsewhere)) return 'none';
  const bare = text.replace(/\\[^]/g, '_').replace(/'[^']*'|"[^"$`]*"/g, '_');
  const programs = bare.split(/[;&|(){}`\n]/).filter((part) => part.trim() !== '').map((part) => basename(part.trim().split(/\s/, 1)[0] ?? ''));
  return !/['"]/.test(bare) && programs.every((program) => ELSEWHERE.has(program)) ? 'all' : 'some';
}

/** Whether a program is one that lets others run elsewhere, and so runs here itself. */
export const isWayElsewhere = (program: string): boolean => ELSEWHERE.has(program);
