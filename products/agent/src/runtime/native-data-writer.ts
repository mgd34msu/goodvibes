import {
  admitInstalledDataWriterOrExplain,
  type InstalledDataWriter,
  type InstalledDataWriterAdmission,
} from '@goodvibes/engine/terminal-shell/native-data-writer';
import { COMPILED_VERSION } from '../version.ts';

export { admitInstalledDataWriterOrExplain, type InstalledDataWriterAdmission };

/** Captured synchronously in the real executable's initial import graph, before its first await. */
export const installedDataWriterAdmission = admitInstalledDataWriterOrExplain({
  moduleUrl: import.meta.url,
  execPath: process.execPath,
  compiledVersion: COMPILED_VERSION,
  platform: process.platform,
});

export const installedDataWriter: InstalledDataWriter = installedDataWriterAdmission.ok ? installedDataWriterAdmission.writer : undefined;
