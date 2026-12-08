// Phase 3 handlers (ety-lsp-spec.md) as pure functions over injected state
// and deps — main.js owns the only connection wiring. Deviation from the
// spec's module-level globals, recorded there as a suggested edit.
//
// All state maps are keyed by FILESYSTEM PATH, not URI: these keys double as
// TypeScript file names, and module resolution calls fileExists/readFile on
// them against the real disk — 'file:///dir/types.js' never exists there.
// The original URI is kept inside the lineMaps entry for publishing.
import ts from 'typescript';
import { CodeActionKind, CompletionItemKind, InsertTextFormat, FileChangeType } from 'vscode-languageserver';
import { fileURLToPath } from 'node:url';
import { LineIndex, hasTrailingLineComment, transformDocument } from './transform.js';
import { tsCategoryToSeverity, resolveModuleName } from './tsHost.js';
import { detectScriptHost, extractScriptProjection, hostScriptPath } from './embedded.js';
import { collectShadowDocs } from './shadowDocs.js';
import { findImplicitDeclarations } from './implicitTypes.js';

export const DEBOUNCE_MS = 200;

// The closed set this milestone offers — the JavaScript primitives. The instant
// an inferred type falls outside it, completion stays silent: that boundary is
// what keeps this a sliver and out of the deferred general-completion problem
// (implementation-plan.md, Milestone 9). `null`, `bigint`, and `symbol` round
// out the primitive set alongside the original four.
const BASE_TYPES = new Set(['string', 'number', 'boolean', 'undefined', 'null', 'bigint', 'symbol']);

// The second closed set (Milestone 11): built-in container/wrapper constructors,
// keyed by the inferred type's symbol name, mapped to a fixed ety-syntax
// skeleton. Curated, not general — anything off this table (and off BASE_TYPES)
// stays silent. Array is handled separately, since an array LITERAL ([]) and a
// `new Array()` share the same inferred type but want different skeletons.
const CONTAINER_TABLE = new Map([
    ['Map', 'Map{}'], ['Set', 'Set{}'],
    ['WeakMap', 'WeakMap{}'], ['WeakSet', 'WeakSet{}'],
    ['Promise', 'Promise{}'],
]);

// A skeleton completion offered as an LSP snippet: the label is the bare ety
// type (`Map{}`), the insertText drops the cursor inside the final bracket pair
// (`Map{$0}`) so the user types the args. Whole-token — the `$0` is a cursor
// hint, not an intra-line completion query, so the line-only invariant holds.
function skeletonItem(label) {
    return {
        label,
        kind: CompletionItemKind.Class,
        insertText: `${label.slice(0, -1)}$0${label.slice(-1)}`,
        insertTextFormat: InsertTextFormat.Snippet,
    };
}

// Map an inferred initializer type to the completion ety offers, or null when it
// falls outside both curated sets. Pure over (type, initializer node, checker):
//   primitive            -> the bare keyword (Milestone 9)
//   array literal `[]`   -> []        |  other array (new Array()) -> Array{}
//   empty object `{}`    -> {}        |  named container by symbol -> <Name>{}
export function inferEtyCompletion(type, initializer, checker) {
    const str = checker.typeToString(type);
    if (BASE_TYPES.has(str)) return { label: str, kind: CompletionItemKind.Keyword };
    if (checker.isArrayType(type)) {
        return skeletonItem(ts.isArrayLiteralExpression(initializer) ? '[]' : 'Array{}');
    }
    if (str === '{}' && ts.isObjectLiteralExpression(initializer)) return skeletonItem('{}');
    const name = type.getSymbol()?.getName();
    if (name && CONTAINER_TABLE.has(name)) return skeletonItem(CONTAINER_TABLE.get(name));
    return null;
}

export function uriToPath(uri) {
    if (uri.startsWith('file://')) return fileURLToPath(uri);
    // Unsaved buffers have no disk path: their URI is `untitled:Untitled-1`.
    // Passing that to the TS language service as a file name throws "Could not
    // find source file" — the colon breaks path normalization, and the missing
    // extension leaves the ScriptKind unknown. Synthesize a stable, sanitized
    // .jsx name instead: .jsx is a superset of .js, so it classifies plain JS
    // and JSX alike and still honors // T: JSDoc. The original URI is what we
    // publish diagnostics against (kept in lineMaps.uri); this is only the key.
    if (uri.startsWith('untitled:')) return uri.replace(/[^a-zA-Z0-9._-]/g, '_') + '.jsx';
    return uri;
}

export function createState() {
    return {
        virtualDocs: new Map(), // path -> virtual source string
        lineMaps: new Map(),    // path -> { vToO, oToV, lineKind, lineIndex, uri }
        versions: new Map(),    // path -> document version (TS cache invalidation)
        // path -> disk epoch, bumped by watcher events for CLOSED files. Kept
        // separate from `versions` (LSP-owned) so a manual bump can never
        // collide with a later document.version and read as "unchanged";
        // getScriptVersion composes both.
        diskVersions: new Map(),
        // Armed by a watched create/delete, read by the TS host's
        // hasInvalidatedResolutions, disarmed after the next program build.
        resolutionsStale: false,
        // Milestone 15 — path -> transformed virtual source for a CLOSED file
        // an open document's own `// T: import` reached (transform-on-read).
        // Keyed and versioned exactly like a raw-disk-fallback file
        // (diskVersions), but the VALUE getScriptSnapshot returns for it is
        // the parsed+transformed source, not raw bytes.
        shadowDocs: new Map(),
        // Milestone 15 — path -> that OPEN document's own kind === 'import'
        // annotations, retained so a later watched-file change can re-walk
        // the import graph without re-parsing the importing document itself.
        importAnnotations: new Map(),
        diagTimers: new Map(),  // path -> debounce timer for diagnostics
        // Host extensions whose `<script>` bodies ety analyzes (Milestone 13).
        // .html on by default; templates opt-in. main.js overwrites this from
        // the `ety.scriptHosts` setting; default kept here so unit tests and a
        // configuration-less client still get .html.
        scriptHosts: ['html'],
        // Auto-annotate quick fix: on by default. main.js overwrites this from
        // the `ety.autoAnnotate` setting; default kept here so unit tests and a
        // configuration-less client still get the suggestion.
        autoAnnotate: true,
    };
}

// The state-map key for a document. Host documents (.html and configured
// templates) get a synthetic `.jsx` key so TypeScript classifies the projection
// as JS; everything else keys on its plain path. Every handler resolves the key
// through here so all call sites agree (Milestone 13).
function resolvePath(state, uri) {
    const path = uriToPath(uri);
    return detectScriptHost(uri, state.scriptHosts) ? hostScriptPath(path) : path;
}

// Milestone 15 / Gate 13 — walk `importAnnotations` (one document's own
// kind === 'import' annotations) and merge any newly-discovered shadow docs
// into state. Shares collectShadowDocs' pure algorithm across both call
// sites (processDocument and onDidChangeWatchedFiles) so the "resolve, skip
// if known, transform, recurse" logic lives in exactly one place. Wrapped in
// its own try/catch: a malformed CLOSED file (parse_ety panicking on garbage
// three imports deep) must not take down the OPEN document's own diagnostics
// — that document's state is already committed by the time this runs.
function collectAndMergeShadowDocs(state, deps, containingFile, importAnnotations) {
    if (importAnnotations.length === 0) return;
    try {
        const shadows = collectShadowDocs({
            containingFile,
            importAnnotations,
            isKnown: p => state.virtualDocs.has(p) || state.shadowDocs.has(p),
            readFile: ts.sys.readFile,
            parseEty: deps.parse_ety,
            transformDocument: (src, anns) => transformDocument(src, anns, findImplicitDeclarations(src)),
            resolveModuleName,
        });
        for (const [shadowPath, virtualSource] of shadows) {
            state.shadowDocs.set(shadowPath, virtualSource);
            // Reuses the disk-epoch field a raw-fallback file already gets
            // bumped on: getScriptVersion needs no Milestone-15-specific change.
            state.diskVersions.set(shadowPath, (state.diskVersions.get(shadowPath) ?? 0) + 1);
        }
    } catch (err) {
        deps.connection.console.error(`ety: shadow-doc walk from ${containingFile} failed: ${err.stack ?? err}`);
    }
}

// Parse + transform synchronously (cheap; hover always has fresh maps), then
// debounce the expensive TS check. A parse_ety throw (malformed addon input,
// future Rust panic surfaced as a JS error) must NOT wipe document state:
// keep the previous virtual doc and maps so hover keeps answering from the
// last good parse. Stale-but-working beats dead.
export function processDocument(state, deps, document) {
    const path = resolvePath(state, document.uri);
    let importAnnotations;
    try {
        // Host documents (.html, configured templates) are pre-projected to a
        // line- and column-parallel JS buffer; the parser, transformer, TS host,
        // and every map below run unchanged over it (Milestone 13).
        const hostKind = detectScriptHost(document.uri, state.scriptHosts);
        const source = hostKind
            ? extractScriptProjection(document.getText(), hostKind).jsSource
            : document.getText();
        const annotations = deps.parse_ety(source);
        const { virtualSource, vToO, oToV, lineKind, ignoredLines, annotatedLines } =
            transformDocument(source, annotations, findImplicitDeclarations(source));
        state.virtualDocs.set(path, virtualSource);
        state.lineMaps.set(path, {
            vToO, oToV, lineKind, ignoredLines, annotatedLines,
            lineIndex: new LineIndex(virtualSource),
            uri: document.uri,
        });
        // document.version is LSP-maintained (didOpen: 1, then increments) —
        // distinct per content, which is all getScriptVersion needs.
        state.versions.set(path, document.version ?? (state.versions.get(path) ?? 0) + 1);
        // Milestone 15 — retained so a later watched-file change can re-walk
        // this document's import graph without re-parsing the document itself.
        importAnnotations = annotations.filter(a => a.kind === 'import');
        state.importAnnotations.set(path, importAnnotations);
    } catch (err) {
        deps.connection.console.error(`ety: keeping last good state for ${document.uri}: ${err.stack ?? err}`);
        return; // no publish either — diagnostics would describe the stale doc
    }
    // Transform-on-read: pull in any closed file this document's own // T:
    // import lines reach, so their // T: types resolve without opening them.
    collectAndMergeShadowDocs(state, deps, path, importAnnotations);

    clearTimeout(state.diagTimers.get(path));
    state.diagTimers.set(path, setTimeout(() => pushDiagnostics(state, deps, path), DEBOUNCE_MS));
}

// TS reports d.start/d.length as ABSOLUTE offsets in the VIRTUAL document.
// Code line: remap the line number, pass the character through (columns are
// identical by the additive-overlay invariant). Injected line (JSDoc or
// hoisted import): the virtual column is meaningless on the original line,
// so underline the owning // T: comment span instead.
export function pushDiagnostics(state, deps, path) {
    const entry = state.lineMaps.get(path);
    if (!entry) return; // closed, or debounce fired before first processDocument
    const { vToO, lineIndex, lineKind, uri } = entry;
    const ignoredLines = entry.ignoredLines ?? new Set();

    // Syntactic diagnostics catch the user's plain JS syntax errors;
    // getSemanticDiagnostics alone silently drops parse errors (pinned in
    // tshost.test.js).
    const located = [];
    for (const d of [
        ...deps.tsService.getSyntacticDiagnostics(path),
        ...deps.tsService.getSemanticDiagnostics(path),
    ]) {
        if (d.start === undefined) {
            // Project-level diagnostics (broken lib, bad compiler option)
            // carry no file location to squiggle. Don't drop them silently —
            // a misconfigured environment would be undebuggable; warn into
            // the client's output panel instead.
            deps.connection.console.warn(
                `ety: project-level diagnostic for ${uri}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`,
            );
            continue;
        }
        located.push(d);
    }
    // Both diagnostic calls above synchronize host data, so any resolution
    // re-run forced by a watched create/delete has happened — disarm the flag
    // so later syncs don't re-resolve the whole program on every build.
    state.resolutionsStale = false;

    const diagnostics = located
        .map(d => {
            const len = d.length ?? 0;
            const vStart = lineIndex.getLineAndChar(d.start);
            const vEnd = lineIndex.getLineAndChar(d.start + len);

            const k = lineKind.get(vStart.line) ?? { kind: 'code' };
            let range;
            // 'implicit' lines (inferred base type, no // T: text) map like code.
            if (k.kind === 'code' || !k.commentRange) {
                range = {
                    start: { line: vToO.get(vStart.line) ?? vStart.line, character: vStart.character },
                    end:   { line: vToO.get(vEnd.line)   ?? vEnd.line,   character: vEnd.character },
                };
            } else {
                range = k.commentRange;
            }

            return {
                range,
                message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
                severity: tsCategoryToSeverity(d.category),
            };
        })
        // `// T: ignore` suppression: drop any diagnostic whose ORIGINAL start
        // line carries the directive. range.start.line is already in original
        // coordinates (code lines remapped via vToO; injected lines collapsed
        // onto their // T: commentRange), so this one check covers both.
        .filter(d => !ignoredLines.has(d.range.start.line));

    deps.connection.sendDiagnostics({ uri, version: state.versions.get(path), diagnostics });
}

// Hover positions arrive in ORIGINAL coordinates; getQuickInfoAtPosition
// takes and returns absolute VIRTUAL offsets. Hovering the // T: text needs
// no special handling: the comment line exists verbatim in the virtual doc,
// so the query lands in comment trivia and TS returns undefined.
export function onHover(state, deps, { textDocument, position }) {
    const path = resolvePath(state, textDocument.uri);
    const entry = state.lineMaps.get(path);
    if (!entry) return null; // not yet processed, or closed (race guard)
    const { oToV, vToO, lineIndex } = entry;

    const virtualLine = oToV.get(position.line) ?? position.line;
    const virtualOffset = lineIndex.getOffset(virtualLine, position.character);

    const info = deps.tsService.getQuickInfoAtPosition(path, virtualOffset);
    if (!info) return null;

    const vStart = lineIndex.getLineAndChar(info.textSpan.start);
    const vEnd = lineIndex.getLineAndChar(info.textSpan.start + info.textSpan.length);

    return {
        contents: ts.displayPartsToString(info.displayParts),
        range: {
            start: { line: vToO.get(vStart.line) ?? vStart.line, character: vStart.character },
            end:   { line: vToO.get(vEnd.line)   ?? vEnd.line,   character: vEnd.character },
        },
    };
}

// Completion requests arrive in ORIGINAL coordinates. Two kinds of suggestion,
// mutually exclusive by cursor position:
//
// 1. Cursor inside an already-typed `// T:` payload (Milestone 9): suggest the
//    governed binding's inferred primitive. The empty `// T:` the user is
//    mid-typing renders `/** @type {} */`, which degrades the BINDING to `any`
//    in the virtual doc (measured). So we never read the binding's type — we
//    read the INITIALIZER expression's type, which the empty annotation does
//    not touch, and widen its literal (0 -> number). Anything outside
//    BASE_TYPES yields nothing: this is deliberately a sliver, not general
//    completion.
// 2. Cursor just after a line's trailing ';' with NO annotation yet: the
//    auto-annotate completion (below), sharing onCodeAction's suggestion logic
//    and its state.autoAnnotate flag.
export function onCompletion(state, deps, { textDocument, position }) {
    const path = resolvePath(state, textDocument.uri);
    const entry = state.lineMaps.get(path);
    if (!entry) return []; // not yet processed, or closed (race guard)
    const { oToV, lineKind, lineIndex } = entry;

    // Position guard: the cursor must sit inside the editable `// T:` span. The
    // injected jsdoc/import line for this original line carries that span as
    // commentRange (original coordinates), so a cursor on the code — or on any
    // other line — is excluded.
    const inPayload = [...lineKind.values()].some(k =>
        k.commentRange
        && k.commentRange.start.line === position.line
        && position.character >= k.commentRange.start.character
        && position.character <= k.commentRange.end.character);

    if (inPayload) {
        const virtualLine = oToV.get(position.line);
        if (virtualLine === undefined) return [];

        // Stubbed services in unit tests don't expose getProgram; only the real
        // TS host can answer inference, which is exactly what this feature needs.
        const program = deps.tsService.getProgram?.();
        const sourceFile = program?.getSourceFile(path);
        if (!sourceFile) return [];
        const checker = program.getTypeChecker();

        // The binding governed by this annotation lives on the cursor's virtual
        // code line. Find that VariableDeclaration and read its initializer's
        // widened type — the empty `@type {}` poisons the binding, never the
        // initializer.
        const lineStart = lineIndex.getOffset(virtualLine, 0);
        const nextStart = lineIndex.lineStarts[virtualLine + 1];
        const lineEnd = nextStart ?? Number.MAX_SAFE_INTEGER;

        let item = null;
        // Return true to short-circuit: ts.forEachChild only stops descending
        // when the callback returns a truthy value, so propagate it up the
        // recursion to halt the moment the governed binding is found.
        const visit = node => {
            if (ts.isVariableDeclaration(node) && node.initializer) {
                const nameStart = node.name.getStart(sourceFile);
                if (nameStart >= lineStart && nameStart < lineEnd) {
                    const type = checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(node.initializer));
                    item = inferEtyCompletion(type, node.initializer, checker);
                    return true;
                }
            }
            return ts.forEachChild(node, visit);
        };
        visit(sourceFile);

        return item ? [item] : [];
    }

    // Auto-annotate completion — the same feature as onCodeAction's quick fix,
    // gated by the same state.autoAnnotate flag, reusing the same suggestion
    // logic. Triggered by typing ';' at the end of an un-annotated variable
    // declaration, so the completion widget offers "// T: <type>" right there
    // and Tab (or Enter) commits it inline, without opening the lightbulb menu.
    if (!state.autoAnnotate) return [];
    const document = deps.documents?.get(textDocument.uri);
    if (!document) return [];

    // Only offer this when the cursor sits right after the line's trailing ';'
    // (trailing whitespace tolerated) — not mid-statement and not already past
    // other trailing content.
    const textBeforeCursor = document.getText({
        start: { line: position.line, character: 0 },
        end: position,
    });
    if (!textBeforeCursor.trimEnd().endsWith(';')) return [];

    const program = deps.tsService.getProgram?.();
    const sourceFile = program?.getSourceFile(path);
    if (!sourceFile) return [];
    const checker = program.getTypeChecker();

    const suggestion = findAutoAnnotateSuggestion(entry, position.line, sourceFile, checker, document);
    if (!suggestion) return [];

    return [{
        label: `// T: ${suggestion.label}`,
        kind: CompletionItemKind.Snippet,
        insertText: ` // T: ${suggestion.label}`,
        detail: 'ety: insert the inferred type annotation',
    }];
}

// Shared by onCodeAction and the ';'-triggered completion in onCompletion
// below: resolve the auto-annotate suggestion for a single ORIGINAL line, or
// null when none applies — already annotated/ignored, not a single-declarator
// VariableStatement with an initializer, a line with an existing trailing
// comment, or an inferred type outside inferEtyCompletion's closed set. Both
// call sites gate on state.autoAnnotate themselves before calling in.
function findAutoAnnotateSuggestion(entry, originalLine, sourceFile, checker, document) {
    const { oToV, lineIndex } = entry;
    const ignoredLines = entry.ignoredLines ?? new Set();
    const annotatedLines = entry.annotatedLines ?? new Set();
    if (annotatedLines.has(originalLine) || ignoredLines.has(originalLine)) return null;
    const virtualLine = oToV.get(originalLine);
    if (virtualLine === undefined) return null; // an injected line has no original code to annotate

    const lineStart = lineIndex.getOffset(virtualLine, 0);
    const nextStart = lineIndex.lineStarts[virtualLine + 1];
    const lineEnd = nextStart ?? Number.MAX_SAFE_INTEGER;

    // A VariableStatement (`let`/`const`/`var ...;`) whose declaration list
    // starts on this virtual line, with exactly one declarator. Multi-
    // declarator lines (`let x = 1, y = 2;`) are skipped — the annotation
    // covers the whole statement, so which declarator's type it should
    // describe is ambiguous; manual annotation stays the way to cover those.
    // A for-loop's `let i = 0` is NOT a VariableStatement (its declaration
    // list hangs directly off the ForStatement), so loop headers are
    // excluded too — intentionally out of scope for this feature.
    let decl = null;
    const visit = node => {
        if (ts.isVariableStatement(node)) {
            const list = node.declarationList;
            const listStart = list.getStart(sourceFile);
            if (listStart >= lineStart && listStart < lineEnd && list.declarations.length === 1) {
                const only = list.declarations[0];
                if (only.initializer) decl = only;
            }
            return;
        }
        return ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    if (!decl) return null;

    const rawLineText = document.getText({
        start: { line: originalLine, character: 0 },
        end: { line: originalLine, character: Number.MAX_SAFE_INTEGER },
    });
    const lineText = rawLineText.replace(/\r?\n$/, '');
    // Appending `// T: <type>` after an EXISTING trailing comment of any
    // kind would land inside that comment's own text (the Rust extractor
    // reads a whole line comment as one span) and never be recognized as
    // a type annotation — so skip rather than produce a silently broken
    // insertion the user would have to notice and fix themselves.
    if (hasTrailingLineComment(lineText)) return null;

    const type = checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(decl.initializer));
    const item = inferEtyCompletion(type, decl.initializer, checker);
    if (!item) return null;

    return { label: item.label, lineLength: lineText.length };
}

// Code actions arrive in ORIGINAL coordinates (params.range). We offer exactly
// one kind of quick fix: "Insert // T: <type>" on an un-annotated `let`/`const`/
// `var` declaration whose initializer infers to a type in the same closed set
// onCompletion already uses — this stays the same deliberate sliver, just
// offered proactively instead of only after the user has typed `// T:`
// themselves. On by default; `ety.autoAnnotate: false` turns it off entirely.
export function onCodeAction(state, deps, { textDocument, range }) {
    if (!state.autoAnnotate) return [];
    const path = resolvePath(state, textDocument.uri);
    const entry = state.lineMaps.get(path);
    if (!entry) return []; // not yet processed, or closed (race guard)
    const { uri } = entry;

    // Stubbed services in unit tests don't expose getProgram; only the real TS
    // host can answer inference, which is exactly what this feature needs.
    const program = deps.tsService.getProgram?.();
    const sourceFile = program?.getSourceFile(path);
    if (!sourceFile) return [];
    const checker = program.getTypeChecker();

    // Needed to read the real line's text (to insert at its end, and to guard
    // against a line that already carries a trailing comment of some kind).
    const document = deps.documents?.get(textDocument.uri);
    if (!document) return [];

    const actions = [];
    for (let originalLine = range.start.line; originalLine <= range.end.line; originalLine++) {
        const suggestion = findAutoAnnotateSuggestion(entry, originalLine, sourceFile, checker, document);
        if (!suggestion) continue;

        const insertAt = { line: originalLine, character: suggestion.lineLength };
        actions.push({
            title: `Insert // T: ${suggestion.label}`,
            kind: CodeActionKind.QuickFix,
            edit: {
                changes: {
                    [uri]: [{ range: { start: insertAt, end: insertAt }, newText: ` // T: ${suggestion.label}` }],
                },
            },
        });
    }
    return actions;
}

// Watched-file events (workspace/didChangeWatchedFiles) are the ONLY signal
// that a CLOSED file changed on disk — e.g. a generator rewriting .types.js.
// Without this, getScriptVersion pins closed files at their first read
// forever and consuming documents type-check against a stale snapshot until
// the file is opened or the server restarts.
export function onDidChangeWatchedFiles(state, deps, { changes }) {
    let touched = false;
    for (const { uri, type } of changes ?? []) {
        const path = uriToPath(uri);
        // Open documents: the editor buffer is authoritative, and didChange
        // already versions it. Bumping here would only force a pointless
        // re-parse of the same virtual doc.
        if (state.virtualDocs.has(path)) continue;
        state.diskVersions.set(path, (state.diskVersions.get(path) ?? 0) + 1);
        // Create/delete can flip a module-resolution RESULT (a previously
        // failed import now resolves, or vice versa). A version bump cannot
        // express that — the file wasn't in the program — so arm the
        // resolution invalidation the TS host exposes.
        if (type !== FileChangeType.Changed) state.resolutionsStale = true;
        // Milestone 15: a changed path's cached shadow content, if any, is now
        // stale. The epoch bump above only helps if the VALUE getScriptSnapshot
        // returns actually changes — drop the entry so it does, and let the
        // re-walk below (same cycle) or a future one repopulate it fresh.
        state.shadowDocs.delete(path);
        touched = true;
    }
    if (!touched) return;
    // Re-walk every open document's own // T: import list immediately, so a
    // shadow entry dropped above is restored within THIS debounce cycle if any
    // open document still imports it — not only on that document's next edit.
    for (const [path, importAnnotations] of state.importAnnotations) {
        collectAndMergeShadowDocs(state, deps, path, importAnnotations);
    }
    // Any open document may import the changed file; re-check them all on the
    // same debounce used for edits (events arrive in bursts on regeneration).
    for (const path of state.lineMaps.keys()) {
        clearTimeout(state.diagTimers.get(path));
        state.diagTimers.set(path, setTimeout(() => pushDiagnostics(state, deps, path), DEBOUNCE_MS));
    }
}

// Prevent unbounded growth: drop all per-document state on close, cancel any
// pending debounce, and clear the document's squigglies in the editor.
export function onDidClose(state, deps, document) {
    const path = resolvePath(state, document.uri);
    clearTimeout(state.diagTimers.get(path));
    state.diagTimers.delete(path);
    state.virtualDocs.delete(path);
    state.lineMaps.delete(path);
    state.versions.delete(path);
    // Milestone 15: stop re-walking a closed document's import graph on future
    // watched-file events. Any shadow docs it alone was responsible for are
    // left in place rather than pruned here — see implementation-plan.md M15
    // "Issues, recorded" (accepted v1 scope: unbounded growth, documented
    // follow-up is reachability-based pruning).
    state.importAnnotations.delete(path);
    deps.connection.sendDiagnostics({ uri: document.uri, diagnostics: [] });
}
