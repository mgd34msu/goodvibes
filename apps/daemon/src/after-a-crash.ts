/**
 * Each of the programs begins with this. With the variable, it was started by systemd in the service that has just ended,
 * as `AFTER_THE_END` in `service-entry.ts` says, and does nothing but end what that has left behind.
 */
if (process.env['GOODVIBES_SERVICE_ENDED']) {
  const { endRestOfService, onceEach } = await import('./service-entry.ts');
  await endRestOfService(onceEach((line) => console.error(line)));
  process.exit(0);
}

export {};
