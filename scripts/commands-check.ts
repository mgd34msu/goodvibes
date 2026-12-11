import { createBuiltinSlashCommands } from '../apps/cli/src/commands.ts';

const commands = createBuiltinSlashCommands();
const seen = new Set<string>();
let errors = 0;

for (const cmd of commands) {
  if (!cmd.name || !/^[a-z0-9-]+$/.test(cmd.name)) {
    console.error(`Invalid command name: "${cmd.name}"`);
    errors += 1;
  }
  if (!cmd.summary.trim()) {
    console.error(`Command "/${cmd.name}" missing summary`);
    errors += 1;
  }
  if (!cmd.usage.startsWith(`/${cmd.name}`)) {
    console.error(`Command "/${cmd.name}" usage must start with "/${cmd.name}" (got "${cmd.usage}")`);
    errors += 1;
  }
  for (const key of [cmd.name, ...(cmd.aliases ?? [])]) {
    if (seen.has(key)) {
      console.error(`Duplicate slash command or alias: "${key}"`);
      errors += 1;
    }
    seen.add(key);
  }
}

if (errors > 0 || commands.length < 25) {
  console.error(`commands:check FAILED (${errors} errors, ${commands.length} commands).`);
  process.exit(1);
}
console.log(`commands:check OK (${commands.length} declarative defineCommand slash commands verified).`);
