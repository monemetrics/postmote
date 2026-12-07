#!/usr/bin/env node
import { run } from './run.ts';

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());

// `pnpm postmote -- args` passes the separator through.
const argv = process.argv.slice(2);
if (argv[0] === '--') argv.shift();

process.exitCode = await run(argv, {
  stdout: (chunk) => process.stdout.write(chunk),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  signal: controller.signal,
});
