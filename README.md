# ety

**Types in comments for plain JavaScript.** Write ordinary `.js`/`.jsx` — no build step, no `.ts` files — and put your types in `// T:` comments. ety is a language server that gives you Type(TypeScript's) diagnostics and hovers on top of untouched JavaScript source. No Compilation, No Watcher library in codebase need.

```javascript
let count = 0;               // T: number
let current = null;          // T: User | null
const cache = new Map();     // T: Map{string, User}
const double = x => x * 2;   // T: (number) => number

function createUser(name, role) {
// T: (name: string, role?: Role) => User
    return { name, role };
}
```

`count = "oops"` now squiggles. Hovering `createUser` shows the full signature. The file on disk stays plain JavaScript that runs anywhere.

⚠️ Note: Ety is under active development. Some features are not yet finalized

## Why? ety - EcmaScript Type Comments.

Ety is inspired from Python's Type Comments, a Hidden GEM(first form of hinting was the Type Comments (PEP 484/[526](https://peps.python.org/pep-0526/))).

<img width="1024" height="559" alt="678063c1-d592-4167-8f12-d535e262b136" src="https://github.com/user-attachments/assets/cffad46b-c416-4dc5-8f56-4e85894b2cb3" />

With it in a Variable Declaration statement  Name & Value are in the focus and Type are secondary(in the METALANE i.e. // T comments). Un-Cluttered and Less Verbose. 


## How it works

ety never rewrites your file. It builds a **virtual document** by inserting JSDoc lines above your annotations, hands that to the TypeScript Language Service, and maps the results back to your real source.

```
.js source ──► Rust parser (Oxc) ──► annotations ──► transformer ──► virtual doc
   ▲                                                                      │
   │                                                                      ▼
   └────── LSP diagnostics / hover ◄──── line maps ◄──── TypeScript Language Service
```

Three invariants make the mapping trivial and robust:

- **Immutable source** — the user's bytes are never edited.
- **Additive overlay** — insertions are always *whole lines* (injected JSDoc, hoisted imports), so character columns on code lines are identical between the real and virtual documents.
- **Line-only mapping** — because columns never shift, the entire source map is two line-number maps (`vToO` / `oToV`). No intra-line offset tracking.

A type error inside an injected JSDoc line is remapped onto the `// T:` comment you can actually edit, so the squiggle always lands on real, editable text.

## Annotation syntax

Generics use `{}` instead of `<>` to avoid JSX/HTML conflicts: `Box{T}` → `Box<T>`, `Map{K, V}` → `Map<K, V>`.

The one disambiguation rule:

| Form | Meaning | Example |
|------|---------|---------|
| `{` **immediately after** an identifier | generic args | `Map{string}` → `Map<string>` |
| `{…}` **immediately followed by** `(` | generic param list | `{T}(T[]) => T[]` → `<T>(T[]) => T[]` |
| anything else | object type, verbatim | `{ id: string }` |

> **The one constraint:** never put a space between a type name and its generic args. `Map{string}` is a generic; `Map {string}` is an object type. Identifiers are unicode-aware, so `Бокс{string}` works too.

Placement is strict — the parser never looks *above* a node:

- **Rule 1 (trailing):** variables, properties, and types use a trailing `// T:` on the *same line*, after the statement ends.
- **Rule 2 (inside-block):** functions and classes use `// T:` on the *first line inside* the body.

**Implicit base types.** A declaration with no `// T:` and a plain literal initializer is read as if it were annotated with the literal's base type. Without this, TypeScript would give a `const` its literal type (`10`).

```javascript
const k = 10;      // read as: const k = 10; // T: number
const s = 'hi';    // read as: const s = 'hi'; // T: string
const on = true;   // read as: const on = true; // T: boolean
```

This only applies to single-declarator `let`/`const`/`var` statements initialized with a number, bigint, string, template string without `${}`, or boolean literal. An explicit `// T:` or a JSDoc block on the declaration takes precedence, so `const k = 10; // T: 10 | 20` stays a union.

Imports get their own form, hoisted to the top of the virtual document:

```javascript
// T: import { User, Role } from './types'
```

### Every form

A single module exercising each supported annotation:

```javascript
// ── Imports — hoisted to the top of the virtual document ──
// T: import { User, Role } from './types'

// ── Variables & properties — Rule 1, trailing on the same line ──
let count = 0;                       // T: number
let current = null;                  // T: User | null  (union)
const cache = new Map();             // T: Map{string, User}
const ids = new Set();               // T: Set{string}
const pending = fetchUser();         // T: Promise{User}
let entries = [];                    // T: [string, number][]  (array of tuples)
const config = {};                   // T: { host: string, port: number }  (object type, verbatim)
const nested = new Map();            // T: Map{string, {id: string}}  (nested object inside a generic)

// ── Functions — Rule 2, first line inside the body ──
function createUser(name, role) {
// T: (name: string, role?: Role) => User
    return { id: crypto.randomUUID(), name, role: role ?? 'user' };
}

// Concise arrows have no block body, so they take a trailing annotation
// on the whole statement (Rule 1):
const double = x => x * 2;           // T: (number) => number

// Function expressions assigned to a variable use the inside-block form:
const greet = function (user) {
// T: (user: User) => string
    return `hi ${user.name}`;
};

// ── Classes & generics — Rule 2 for the class and each method ──
class Box {
// T: {T}
    value;                           // T: T
    map(fn) {
        // T: {U}((T) => U) => Box{U}
        return new Box(fn(this.value));
    }
}

const boxed = new Box(42);           // T: Box{number}
```

Each becomes a JSDoc line in the virtual document — `// T: number` → `/** @type {number} */`, the class `// T: {T}` → `/** @template T */`, and a function signature is given synthetic parameter names where you omit them (`(number) => number` → `(p0: number) => number`). You never see any of that; it lives only in the document handed to TypeScript.

### Suppressing diagnostics

A `// T: ignore` directive silences every diagnostic on the line it sits on —
the ety analog of `@ts-ignore`, but trailing (same line) rather than above, to
match the "never look above a node" rule. `// T:i` is the shorthand.

```javascript
const user = getUser();
user.naem;                 // T: ignore   (typo silenced on this line)
widen(0.1 + 0.2);          // T:i         (shorthand)
```

To silence a span rather than a single line, bracket it with
`// T: ignore-start` and `// T: ignore-end`. Every line in the inclusive range
— both marker lines included — is suppressed:

```javascript
// T: ignore-start
const legacy = doStuff();  // diagnostics here are silenced
legacy.whatever();         // …and here
// T: ignore-end
```

An `ignore-start` with no matching `ignore-end` suppresses through the end of
the file; a stray `ignore-end` with no open block does nothing.

These directives inject nothing into the virtual document; they only mark lines
so the language server drops any diagnostic that maps back to them. Only the
exact payloads `ignore`, `i`, `ignore-start`, and `ignore-end` are directives —
a type literally named `ignored` is still a normal annotation.

## Installation

The pre-built distribution packages for the editor plugins are available in the repository:

- **VS Code:** Install [`client/ety-client-0.0.2.vsix`](client/ety-client-0.0.2.vsix) via the *Extensions: Install from VSIX...* command.
- **JetBrains (IntelliJ, WebStorm, PyCharm):** Install [`client-jetbrains/build/distributions/ety-jetbrains-0.0.2.zip`](client-jetbrains/build/distributions/ety-jetbrains-0.0.2.zip) via the *Install Plugin from Disk...* action.
- **Neovim:** There is no packaged file. Install directly via your plugin manager (e.g., `lazy.nvim`) pointing to the [`client-neovim`](client-neovim) directory. See the [Neovim client README](client-neovim/README.md) for details.

## Checking in CI (`ety check`)

`ety check` type-checks your `// T:` annotations from the command line — the CI counterpart of the editor plugins, like `tsc --noEmit` for TypeScript. It runs the same pipeline as the language server, so it reports exactly the errors the editor shows, on the same lines (`// T: ignore` included).

```bash
npm run build:parser            # once: the CLI loads the native parser
npm run check                   # check the current directory
npm run check -- src lib/a.js   # check specific directories and/or files
```

```
src/user.js:12:1 - error: Type 'string' is not assignable to type 'number'.

Checked 24 files: 1 error, 0 warnings.
```

Directories are searched for `.js`, `.jsx`, `.mjs`, `.cjs` and `.html` files; `node_modules` and dot-directories are skipped. All files are checked together as one program, so `// T: import` types resolve between them (and from imported files outside the list).

| Option | Meaning |
|--------|---------|
| `--format pretty` | `file:line:col - severity: message` (default) |
| `--format json` | machine-readable summary + diagnostics, 1-based positions |
| `--format github` | GitHub Actions annotations: errors appear inline on the PR diff. Chosen automatically when `GITHUB_ACTIONS` is set |
| `--hosts html,jsp` | which host files' `<script>` blocks to check (default: `html`) |
| `--warnings-as-errors` | fail on warnings too |

Exit codes: `0` clean, `1` type errors found, `2` usage or setup problem (unknown option, missing path, unreadable file, native parser not built).

### GitHub Actions

The CLI isn't published to npm yet and only a macOS parser binary is prebuilt, so a CI job builds the parser from a checkout of this repo first:

```yaml
jobs:
  ety:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dtolnay/rust-toolchain@stable
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm run build:parser
      - run: npm run check -- src   # errors show up as PR annotations
```

## Project layout

```
crates/ety-parser/   Rust (Oxc) → napi addon: extracts // T: annotations from the AST
server/              Node LSP server
  src/transform.js     virtual-doc builder + the {} scanners (pure, no I/O)
  src/tsHost.js        TypeScript Language Service host
  src/handlers.js      diagnostics + hover, as pure (state, deps) functions
  src/main.js          connection wiring only
  src/check.js         `ety check` core: file discovery, batch check, output formats
  src/cli.js           `ety check` command-line entry point
client/              VS Code extension (launches the server over IPC)
fixtures/            contract (napi boundary), transform (golden), workspace (e2e)
```

It's an npm workspaces monorepo (`crates/ety-parser`, `server`, `client`).

## Build & test

```bash
npm install
npm run build:parser   # compiles the Rust napi addon (requires the Rust toolchain)
npm test               # 120 Node unit/integration tests (vitest)
cargo test --manifest-path crates/ety-parser/Cargo.toml   # 20 Rust tests
npm run test:e2e       # 5 end-to-end tests in a real VS Code (downloads VS Code once)
npm run check -- fixtures/workspace   # run the ety check CLI (these fixtures fail on purpose)
```

CI (`.github/workflows/ci.yml`) runs all three layers on every push; e2e runs headless under xvfb on Linux.

### Pinned dependencies

Both are pinned exactly and guarded by tests that fail loudly on drift, because behavior is version-sensitive:

- **Oxc** `=0.135.0` (parser)
- **TypeScript** `6.0.3` (language service)

## Try it in VS Code

The end-to-end suite is the turnkey demo — it launches a real VS Code with the
extension loaded against `fixtures/workspace/` and asserts hover and diagnostics:

```bash
npm install && npm run build:parser && npm run test:e2e
```

### Interactive session

For a hands-on session, the repo ships a `.vscode/launch.json` with a
`"Run Extension"` configuration (`extensionDevelopmentPath` → `client/`,
pre-opening `fixtures/workspace/`). Open the repo root in VS Code and press
<kbd>F5</kbd> — a second **[Extension Development Host]** window opens with the
extension loaded and the server running. Unlike `test:e2e`, this window stays
open: open any `.js`/`.jsx` file, add a `// T:` annotation and introduce a type
error — it squiggles on the right line, and hovering an annotated symbol shows
its type.

```bash
npm install && npm run build:parser   # one-time: the addon must exist first
code .                                 # open the repo root, then press F5
```

No file to spare? A scratch buffer works too: <kbd>Cmd/Ctrl+N</kbd>, set the
language to **JavaScript** (status bar, bottom-right — unsaved buffers start as
plaintext), and type. The extension attaches to `untitled:` buffers as well as
saved files, so `let test = 1 // T: number` then `test = "hello"` squiggles
without ever hitting disk.

Edited `client/` or `server/` code? Reload the dev host with <kbd>Cmd/Ctrl+R</kbd>.
Breakpoints work in both the client and the forked server process.

## v1 limitations

- **No autocompletion inside `// T:`** — completion would land in comment trivia in the virtual document. Hover and diagnostics are the core and don't depend on it.

## FAQ / Known Behavior

**Why does the type hover/popup appear next to the variable in IntelliJ? Can it be moved?**
The exact placement of the Hover popup is controlled entirely by the IDE (IntelliJ/VS Code), not the language server. `ety` provides the text range and the markdown content, but the IDE decides where to draw the floating window. 

If you are instead seeing inline ghost text (Inlay Hints) like `let count: number = 0`, this is being generated by IntelliJ's built-in JavaScript engine, as `ety` does not currently implement LSP Inlay Hints. You can control or disable these native hints in JetBrains IDEs under **Settings** > **Editor** > **Inlay Hints** > **TypeScript / JavaScript**.
