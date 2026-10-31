#!/usr/bin/env node
import { main } from "./cli.js";

try {
  process.exitCode = await main(process.argv.slice(2), {
    stdout: (s) => process.stdout.write(`${s}\n`),
    stderr: (s) => process.stderr.write(`${s}\n`),
    cwd: process.cwd(),
    env: process.env,
    isTTY: Boolean(process.stdout.isTTY),
  });
} catch (err) {
  process.stderr.write(`whatchanged crashed: ${(err as Error).stack ?? err}\nPlease report this at https://github.com/git-ishaan/whatchanged/issues\n`);
  process.exitCode = 2;
}
