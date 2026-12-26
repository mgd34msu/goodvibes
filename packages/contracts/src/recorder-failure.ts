/** Why a program that records gives no sound: for the service, which starts one, and for the page, whose desktop app does. */
export interface RecorderFailureDiagnosis {
  readonly cause: 'sound_system_missing' | 'device_missing' | 'permission_denied' | 'device_busy' | 'backend_missing' | 'unknown';
  readonly summary: string;
}

export const NO_MICROPHONE = 'No microphone was found';
export const NO_RECORDER = 'No program that can record was found. Install one of pipewire, pulseaudio-utils, alsa-utils, ffmpeg and sox.';

/** Tells from what the program that records has written why there is no sound. */
export function diagnoseRecorderFailure(stderr: string): RecorderFailureDiagnosis {
  const lower = stderr.toLowerCase();
  // These programs don't write this themselves. It is how a program that is missing is told, which has "no such file" in it too
  if (lower.includes('enoent')) return { cause: 'backend_missing', summary: NO_RECORDER };
  // As in a container, or when GoodVibes runs without a desktop
  if (/pw_context_connect|pa_context_connect|connection failure|connection refused|host is down/.test(lower)) {
    return { cause: 'sound_system_missing', summary: 'GoodVibes can\'t reach the sound system of this computer' };
  }
  // Before what comes next: ffmpeg writes "cannot open audio device" with one of these behind it
  if (/permission denied|eacces|not authorized|microphone access/.test(lower)) {
    return { cause: 'permission_denied', summary: 'The system doesn\'t let GoodVibes use the microphone' };
  }
  if (/device or resource busy|ebusy|already in use/.test(lower)) {
    return { cause: 'device_busy', summary: 'Another program has the microphone' };
  }
  // A microphone that isn't there is a file or a node to some of these programs
  if (/no such (?:device|file|entity)|no target node|node not found|cannot find card|no audio|cannot open audio/.test(lower)) {
    return { cause: 'device_missing', summary: NO_MICROPHONE };
  }
  if (lower.includes('not found')) return { cause: 'backend_missing', summary: NO_RECORDER };
  const said = stderr.trim().split('\n').at(-1);
  return { cause: 'unknown', summary: `The microphone could not be recorded${said ? `: ${said}` : ''}` };
}
