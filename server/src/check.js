// `ety check` core: batch type-checking for CI, with no editor attached.
//
// Deliberately NOT a second pipeline. It drives the very same handlers the
// language server runs (processDocument -> pushDiagnostics) through a fake
// connection that captures publishes instead of sending them. Line remapping,
// `// T: ignore`, implicit base types, script-host projection and shadow docs
// therefore behave identically in CI and in the editor: if one drifted from
// the other, a file could be green in VS Code and red in CI (or vice versa).
//
// Pure apart from the injected readFile/parse_ety, so it is unit-testable
// without the filesystem; cli.js owns argv, discovery I/O and process exit.
import { readdirSync, statSync } from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTsService } from './tsHost.js';
import { createState, processDocument, pushDiagnostics, uriToPath } from './handlers.js';
import { detectScriptHost } from './embedded.js';

export const JS_EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs'];

// LSP DiagnosticSeverity numbers -> names (1 Error, 2 Warning, 3 Info, 4 Hint).
const SEVERITY_NAMES = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };

// Directories never descended into during discovery. Dot-dirs cover .git,
// .vscode-test, .idea etc.; explicit file arguments bypass this entirely.
const SKIP_DIRS = new Set(['node_modules']);

function isCheckable(path, scriptHosts) {
    const dot = path.lastIndexOf('.');
    const ext = dot >= 0 ? path.slice(dot + 1).toLowerCase() : '';
    return JS_EXTENSIONS.includes(ext) || detectScriptHost(path, scriptHosts) !== null;
}

// Expand CLI targets (files and/or directories) into a sorted, de-duplicated
// list of absolute paths. A file named explicitly is always included, even
// with an unusual extension: the user asked for it. Missing targets are
// reported back rather than thrown, so the CLI can name all of them at once.
export function discoverFiles(targets, { cwd = process.cwd(), scriptHosts = ['html'] } = {}) {
    const found = new Set();
    const missing = [];
    const walk = dir => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && isCheckable(full, scriptHosts)) found.add(full);
        }
    };
    for (const target of targets.length ? targets : ['.']) {
        const abs = resolve(cwd, target);
        let stat;
        try { stat = statSync(abs); } catch { missing.push(target); continue; }
        if (stat.isDirectory()) walk(abs);
        else found.add(abs);
    }
    return { files: [...found].sort(), missing };
}

// Type-check `files` (absolute paths) as ONE program, the way the editor sees
// a workspace with all of them open. Returns
//   { results: [{ path, diagnostics: [{ line, character, endLine,
//                 endCharacter, severity, message }] }],   // 0-based
//     projectWarnings: string[], failures: string[] }
// sorted by path. Files that could not be processed (unreadable, parser
// threw) land in `failures` rather than silently passing.
export function checkFiles({ files, readFile, parse_ety, scriptHosts = ['html'], root = process.cwd() }) {
    const state = createState();
    state.scriptHosts = scriptHosts;
    const published = new Map(); // uri -> diagnostics[]
    const projectWarnings = [];
    const failures = [];
    const deps = {
        parse_ety,
        connection: {
            sendDiagnostics: ({ uri, diagnostics }) => published.set(uri, diagnostics),
            console: {
                warn: msg => projectWarnings.push(msg),
                error: msg => failures.push(msg),
            },
        },
    };
    deps.tsService = createTsService({
        virtualDocs: state.virtualDocs,
        versions: state.versions,
        diskVersions: state.diskVersions,
        shadowDocs: state.shadowDocs,
        workspaceRoot: root,
    });

    const keys = []; // [stateKey, uri, path]
    for (const path of files) {
        const text = readFile(path);
        if (text === undefined) { failures.push(`ety: cannot read ${path}`); continue; }
        const uri = pathToFileURL(path).href;
        processDocument(state, deps, { uri, version: 1, getText: () => text });
        // processDocument keys host docs (.html) as `<path>.jsx`; look the
        // key up the same way it did rather than re-deriving the rule here.
        const key = detectScriptHost(uri, scriptHosts) ? `${uriToPath(uri)}.jsx` : uriToPath(uri);
        keys.push([key, uri, path]);
    }

    // processDocument debounces the TS check for typing latency; a batch run
    // has no typist. Cancel every timer and publish synchronously instead.
    // The program is built once and reused: no version changes between calls.
    for (const timer of state.diagTimers.values()) clearTimeout(timer);
    state.diagTimers.clear();

    const results = [];
    for (const [key, uri, path] of keys) {
        if (!state.lineMaps.has(key)) continue; // parse failed: already in failures
        pushDiagnostics(state, deps, key);
        const diagnostics = (published.get(uri) ?? []).map(d => ({
            line: d.range.start.line,
            character: d.range.start.character,
            endLine: d.range.end.line,
            endCharacter: d.range.end.character,
            severity: SEVERITY_NAMES[d.severity] ?? 'error',
            message: d.message,
        }));
        results.push({ path, diagnostics });
    }
    return { results, projectWarnings: [...new Set(projectWarnings)], failures };
}

export function summarize(results) {
    let errors = 0, warnings = 0;
    for (const { diagnostics } of results) {
        for (const d of diagnostics) {
            if (d.severity === 'error') errors++;
            else if (d.severity === 'warning') warnings++;
        }
    }
    return { files: results.length, errors, warnings };
}

// ---- formatters: pure (results, root) -> string -------------------------

const rel = (root, path) => relative(root, path).split(sep).join('/') || path;

// file:line:col - severity: message. 1-based, the shape editors and most
// terminals turn into clickable links.
export function formatPretty(results, root) {
    const lines = [];
    for (const { path, diagnostics } of results) {
        for (const d of diagnostics) {
            const [first, ...rest] = d.message.split('\n');
            lines.push(`${rel(root, path)}:${d.line + 1}:${d.character + 1} - ${d.severity}: ${first}`);
            for (const r of rest) lines.push('  ' + r);
        }
    }
    const { files, errors, warnings } = summarize(results);
    lines.push(`${lines.length ? '\n' : ''}Checked ${files} file${files === 1 ? '' : 's'}: ` +
        `${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}.`);
    return lines.join('\n');
}

export function formatJson(results, root) {
    return JSON.stringify({
        summary: summarize(results),
        files: results
            .filter(r => r.diagnostics.length)
            .map(r => ({
                file: rel(root, r.path),
                // 1-based, matching pretty/github output and ESLint's JSON.
                diagnostics: r.diagnostics.map(d => ({
                    ...d,
                    line: d.line + 1, character: d.character + 1,
                    endLine: d.endLine + 1, endCharacter: d.endCharacter + 1,
                })),
            })),
    }, null, 2);
}

// GitHub Actions workflow commands: each becomes an inline annotation on the
// PR diff. Data must escape % CR LF; properties additionally : and ,.
const ghData = s => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const ghProp = s => ghData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const GH_LEVEL = { error: 'error', warning: 'warning', info: 'notice', hint: 'notice' };

export function formatGithub(results, root) {
    const lines = [];
    for (const { path, diagnostics } of results) {
        for (const d of diagnostics) {
            const props = [
                `file=${ghProp(rel(root, path))}`,
                `line=${d.line + 1}`, `col=${d.character + 1}`,
                `endLine=${d.endLine + 1}`,
                ...(d.endLine === d.line ? [`endColumn=${d.endCharacter + 1}`] : []),
                `title=ety`,
            ];
            lines.push(`::${GH_LEVEL[d.severity]} ${props.join(',')}::${ghData(d.message)}`);
        }
    }
    return lines.join('\n');
}

export const FORMATTERS = { pretty: formatPretty, json: formatJson, github: formatGithub };
