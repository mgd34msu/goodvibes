import { unrefTimer } from '@goodvibes/contracts';
import type { AcpSubprocessLike } from '@goodvibes/driver-acp';
import { NdjsonLineBuffer } from '@goodvibes/driver-core';

/** End a program, by force if it has not gone after two seconds. */
export async function stopProgram(proc: AcpSubprocessLike): Promise<void> {
  proc.kill();
  const force = setTimeout(() => proc.kill('SIGKILL'), 2_000);
  unrefTimer(force);
  await proc.exited.catch(() => {});
  clearTimeout(force);
}

/** Read a stream line by line until it closes or `onLine` asks to stop. */
export async function readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => boolean | void): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const buffer = new NdjsonLineBuffer();
  try {
    while (true) {
      const { value, done } = await reader.read();
      const lines = done ? [...buffer.push(decoder.decode()), ...buffer.flush()] : buffer.push(decoder.decode(value, { stream: true }));
      for (const line of lines) {
        if (onLine(line.trim()) === true) return;
      }
      if (done) return;
    }
  } catch {
    // The process went away.
  } finally {
    reader.releaseLock();
  }
}
