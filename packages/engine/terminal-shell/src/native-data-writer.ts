import { admitInstalledClientDataWriter } from '@goodvibes/engine/platform/platform/runtime/self-update';

export type InstalledClientDataOptions = Parameters<typeof admitInstalledClientDataWriter>[0];
export type InstalledDataWriter = ReturnType<typeof admitInstalledClientDataWriter>;

export type InstalledDataWriterAdmission =
  | { readonly ok: true; readonly writer: InstalledDataWriter }
  | { readonly ok: false; readonly message: string };

/**
 * Admit the installed executable, and when it is refused say what to do about
 * it. Shared between the terminal app and the Agent so both report the same
 * refusal message while each captures its own `import.meta.url` at load.
 */
export function admitInstalledDataWriterOrExplain(
  options: InstalledClientDataOptions,
  admit: typeof admitInstalledClientDataWriter = admitInstalledClientDataWriter,
): InstalledDataWriterAdmission {
  try {
    return { ok: true, writer: admit(options) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      message: `This installation cannot be verified (${reason}). `
        + 'Run the program from the file the official installer placed, not from a hard link, a copy or a moved file; '
        + 'if it was installed another way, reinstall it with the official installer.',
    };
  }
}
