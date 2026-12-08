#!/usr/bin/env node
// `ety check` — CI entry point. Plumbing only (argv, I/O, exit code); the
// behavior lives in check.js and is unit-tested there, same split as
// main.js -> handlers.js.
//
// Exit codes: 0 clean, 1 type errors found (or warnings with
// --warnings-as-errors), 2 usage/environment problem (bad flag, missing
// target, unreadable file, parser crash).
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { resolveScriptHosts } from './embedded.js';
import { discoverFiles, checkFiles, summarize, FORMATTERS } from './check.js';

const USAGE = `Usage: ety check [paths...] [options]

Type-check plain JavaScript annotated with // T: comments.
Paths may be files or directories (default: current directory).
node_modules and dot-directories are skipped during discovery.

Options:
  --format <pretty|json|github>  Output format (default: pretty;
                                 github when $GITHUB_ACTIONS is set)
  --hosts <ext,ext>              Script-host extensions to check
                                 <script> bodies of (default: html)
  --warnings-as-errors           Exit 1 on warnings too
  -h, --help                     Show this help`;

function fail(message) {
    process.stderr.write(`ety: ${message}\n\n${USAGE}\n`);
    process.exit(2);
}

let parsed;
try {
    parsed = parseArgs({
        allowPositionals: true,
        options: {
            format: { type: 'string' },
            hosts: { type: 'string' },
            'warnings-as-errors': { type: 'boolean', default: false },
            help: { type: 'boolean', short: 'h', default: false },
        },
    });
} catch (err) {
    fail(err.message);
}

const { values, positionals } = parsed;
if (values.help) {
    process.stdout.write(USAGE + '\n');
    process.exit(0);
}
const [command, ...targets] = positionals;
if (command !== 'check') fail(command ? `unknown command '${command}'` : 'missing command');

const format = values.format ?? (process.env.GITHUB_ACTIONS === 'true' ? 'github' : 'pretty');
if (!FORMATTERS[format]) fail(`unknown --format '${format}'`);
const scriptHosts = resolveScriptHosts(values.hosts?.split(','));
const root = process.cwd();

const { files, missing } = discoverFiles(targets, { cwd: root, scriptHosts });
if (missing.length) fail(`no such file or directory: ${missing.join(', ')}`);

// Loaded only once the args are known to be good: parser.js throws at import
// time when the native addon is missing, and --help should still work then.
let parse_ety;
try {
    ({ parse_ety } = await import('./parser.js'));
} catch (err) {
    process.stderr.write(`ety: ${err.message}\n`);
    process.exit(2);
}

const { results, projectWarnings, failures } = checkFiles({
    files, readFile: ts.sys.readFile, parse_ety, scriptHosts, root,
});

for (const w of projectWarnings) process.stderr.write(`${w}\n`);
const out = FORMATTERS[format](results, root);
if (out) process.stdout.write(out + '\n');
// GitHub annotations print nothing for a clean run; still leave a log line.
if (format === 'github') {
    const { files: n, errors, warnings } = summarize(results);
    process.stderr.write(`ety: checked ${n} files: ${errors} errors, ${warnings} warnings\n`);
}
for (const f of failures) process.stderr.write(`${f}\n`);

const { errors, warnings } = summarize(results);
if (failures.length) process.exit(2);
process.exit(errors > 0 || (values['warnings-as-errors'] && warnings > 0) ? 1 : 0);
