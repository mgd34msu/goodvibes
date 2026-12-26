/**
 * Each of the programs begins with this. With the variable, it was started by systemd in the service that has just ended,
 * as `AFTER_THE_END` in `service-entry.ts` says, and does nothing but end what that has left behind.
 */
if (process.env['GOODVIBES_SERVICE_ENDED']) {
  const timeIsUp = new AbortController();
  // When the user has set a time for the end themselves, systemd says so once it is over.
  process.once('SIGTERM', () => timeIsUp.abort());
  const { endRestOfService, onceEach } = await import('./service-entry.ts');
  await endRestOfService(onceEach((line) => console.error(line)), timeIsUp.signal);
  process.exit(0);
}

export {};
