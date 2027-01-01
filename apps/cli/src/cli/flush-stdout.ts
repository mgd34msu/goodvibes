/**
 * Closes the output and resolves when its reader has taken all of it, or has gone away as `head` does.
 * `process.exit` alone drops what is still on its way to a pipe.
 */
export async function outputWritten(): Promise<void> {
  await Promise.all([process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => {
    stream.on('error', () => resolve());
    stream.end(() => resolve());
  })));
}
