// `ety check` core (check.js): real parser + real TS service, in-memory files.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { parse_ety } from '../src/parser.js';
import { checkFiles, discoverFiles, summarize, formatPretty, formatGithub, formatJson } from '../src/check.js';

const ROOT = '/virtual/proj';

function run(files, opts = {}) {
    const map = new Map(Object.entries(files).map(([k, v]) => [join(ROOT, k), v]));
    return checkFiles({
        files: [...map.keys()],
        readFile: p => map.get(p),
        parse_ety,
        root: ROOT,
        ...opts,
    });
}

describe('checkFiles', () => {
    it('reports a // T: type error on the ORIGINAL line, synchronously (no debounce)', () => {
        const { results, failures } = run({ 'a.js': 'let count = 0; // T: number\ncount = "oops";\n' });
        expect(failures).toEqual([]);
        expect(results).toHaveLength(1);
        expect(results[0].diagnostics).toEqual([
            expect.objectContaining({ line: 1, character: 0, severity: 'error' }),
        ]);
    });

    it('a clean file yields no diagnostics', () => {
        const { results } = run({ 'a.js': 'let count = 0; // T: number\ncount = 5;\n' });
        expect(summarize(results)).toEqual({ files: 1, errors: 0, warnings: 0 });
    });

    it('honors // T: ignore exactly like the editor', () => {
        const { results } = run({ 'a.js': 'let count = 0; // T: number\ncount = "oops"; // T: ignore\n' });
        expect(results[0].diagnostics).toEqual([]);
    });

    // Module resolution consults the real disk (as in the editor), so the
    // import tests need real files rather than the in-memory map.
    describe('// T: import across files', () => {
        const write = () => {
            const dir = mkdtempSync(join(tmpdir(), 'ety-check-'));
            writeFileSync(join(dir, 'types.js'), 'export class User {\n    id = 0; // T: number\n}\n');
            writeFileSync(join(dir, 'main.js'),
                "// T: import { User } from './types'\nconst u = { id: 'x' }; // T: User\nexport {};\n");
            return dir;
        };
        const check = (dir, names) => checkFiles({
            files: names.map(n => join(dir, n)), readFile: ts.sys.readFile, parse_ety, root: dir,
        });

        it('resolves types between checked files as one program', () => {
            const dir = write();
            try {
                const main = check(dir, ['types.js', 'main.js']).results.find(r => r.path.endsWith('main.js'));
                expect(main.diagnostics.map(d => [d.line, d.message])).toEqual([
                    [1, expect.stringContaining("Type 'string' is not assignable to type 'number'")],
                ]);
            } finally { rmSync(dir, { recursive: true, force: true }); }
        });

        it('pulls in an unchecked import target via shadow docs', () => {
            const dir = write();
            try {
                const { results } = check(dir, ['main.js']);
                expect(results).toHaveLength(1);
                expect(results[0].diagnostics.map(d => d.line)).toEqual([1]);
            } finally { rmSync(dir, { recursive: true, force: true }); }
        });
    });

    it('checks <script> bodies of script-host documents on their original line', () => {
        const html = '<html>\n<script>\nlet n = 0; // T: number\nn = "x";\n</script>\n</html>\n';
        const { results } = run({ 'page.html': html });
        expect(results[0].path).toBe(join(ROOT, 'page.html'));
        expect(results[0].diagnostics.map(d => d.line)).toEqual([3]);
    });

    it('an unreadable file is a failure, never a silent pass', () => {
        const { results, failures } = checkFiles({
            files: [join(ROOT, 'gone.js')], readFile: () => undefined, parse_ety, root: ROOT,
        });
        expect(results).toEqual([]);
        expect(failures).toHaveLength(1);
    });
});

describe('formatters', () => {
    const results = [{
        path: join(ROOT, 'src/a.js'),
        diagnostics: [{ line: 1, character: 2, endLine: 1, endCharacter: 7, severity: 'error', message: "100% bad,\nreally" }],
    }];

    it('pretty: 1-based file:line:col and a summary', () => {
        const out = formatPretty(results, ROOT);
        expect(out).toContain('src/a.js:2:3 - error: 100% bad,');
        expect(out).toContain('  really');
        expect(out).toContain('Checked 1 file: 1 error, 0 warnings.');
    });

    it('github: escapes workflow-command data and properties', () => {
        expect(formatGithub(results, ROOT)).toBe(
            '::error file=src/a.js,line=2,col=3,endLine=2,endColumn=8,title=ety::100%25 bad,%0Areally',
        );
    });

    it('json: 1-based positions, clean files omitted', () => {
        const parsed = JSON.parse(formatJson([...results, { path: join(ROOT, 'b.js'), diagnostics: [] }], ROOT));
        expect(parsed.summary).toEqual({ files: 2, errors: 1, warnings: 0 });
        expect(parsed.files).toHaveLength(1);
        expect(parsed.files[0]).toMatchObject({ file: 'src/a.js', diagnostics: [{ line: 2, character: 3 }] });
    });
});

describe('discoverFiles', () => {
    it('walks directories for JS + host files, skipping node_modules and dot-dirs', () => {
        const dir = mkdtempSync(join(tmpdir(), 'ety-check-'));
        try {
            for (const d of ['src', 'node_modules/x', '.git']) mkdirSync(join(dir, d), { recursive: true });
            for (const f of ['src/a.js', 'src/b.jsx', 'src/c.mjs', 'src/page.html', 'src/notes.md',
                'node_modules/x/i.js', '.git/h.js']) writeFileSync(join(dir, f), '');
            const { files, missing } = discoverFiles(['.', 'nope'], { cwd: dir });
            expect(files.map(f => f.slice(dir.length + 1))).toEqual(
                ['src/a.js', 'src/b.jsx', 'src/c.mjs', 'src/page.html'],
            );
            expect(missing).toEqual(['nope']);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
