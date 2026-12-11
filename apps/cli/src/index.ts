#!/usr/bin/env bun
import { runCli } from './cli.ts';

const code = await runCli({ argv: process.argv.slice(2) });
process.exit(code);
