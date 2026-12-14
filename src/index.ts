#!/usr/bin/env node
import { parseArgs, run, UsageError, wantsHelp } from './cli.js';
import { serve } from './http.js';
import { startMcp } from './mcp.js';
import { complain } from './text.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const help = wantsHelp(cmd ?? '', argv.slice(1));

try {
  if (cmd === 'mcp' && !help) {
    parseArgs(cmd, argv.slice(1));
    await startMcp();
  } else if (cmd === 'serve' && !help) {
    const { flags } = parseArgs(cmd, argv.slice(1));
    serve(flags.port === undefined ? 7777 : Number(flags.port));
  } else {
    await run(argv);
  }
} catch (err) {
  // A wrong field name is a user mistake, not a crash to dump a stack trace for.
  complain(`git-infra: ${(err as Error).message}`);
  if (err instanceof UsageError) complain('"git-infra --help" lists the commands and the options.');
  process.exitCode = err instanceof UsageError ? 2 : 1;
}
