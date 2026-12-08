// Implicit base-type inference: an un-annotated declaration with a plain
// literal initializer is projected as if it carried `// T: <base type>`
// (`const k = 10` reads as `const k = 10 // T: number`).
import { describe, it, expect, vi } from 'vitest';
import { findImplicitDeclarations } from '../src/implicitTypes.js';
import { transformDocument } from '../src/transform.js';
import { createState, processDocument, onHover, pushDiagnostics } from '../src/handlers.js';
import { createTsService } from '../src/tsHost.js';
import { parse_ety } from '../src/parser.js';

describe('findImplicitDeclarations', () => {
    it('maps each literal kind to its base type', () => {
        const src = [
            'const n = 10;',
            'const neg = -1.5;',
            "const s = 'hi';",
            'const t = `plain`;',
            'const b = false;',
            'const big = 10n;',
            'let l = 0;',
            'var v = "x";',
        ].join('\n');
        expect(findImplicitDeclarations(src)).toEqual([
            { line: 0, type: 'number' },
            { line: 1, type: 'number' },
            { line: 2, type: 'string' },
            { line: 3, type: 'string' },
            { line: 4, type: 'boolean' },
            { line: 5, type: 'bigint' },
            { line: 6, type: 'number' },
            { line: 7, type: 'string' },
        ]);
    });

    it('skips non-literal, multi-declarator, destructuring and JSDoc-typed declarations', () => {
        const src = [
            'const a = foo();',
            'const t = `x${a}`;',
            'const o = {};',
            'const n = null;',
            'let x = 1, y = 2;',
            'const { z } = 1;',
            '/** @type {1} */',
            'const one = 1;',
            'foo(); const late = 1;',
            'for (let i = 0; i < 3; i++) {}',
        ].join('\n');
        expect(findImplicitDeclarations(src)).toEqual([]);
    });

    it('finds nested declarations (function bodies, blocks, exports)', () => {
        const src = 'export const k = 1;\nfunction f() {\n    const s = "a";\n}\n';
        expect(findImplicitDeclarations(src)).toEqual([
            { line: 0, type: 'number' },
            { line: 2, type: 'string' },
        ]);
    });
});

describe('transformDocument with implicit declarations', () => {
    it('injects a @type line above the declaration', () => {
        const src = 'const k = 10;\n';
        const { virtualSource, vToO, oToV, lineKind } = transformDocument(src, [], findImplicitDeclarations(src));
        expect(virtualSource).toBe('/** @type {number} */\nconst k = 10;\n');
        expect(vToO.get(0)).toBe(0);
        expect(oToV.get(0)).toBe(1);
        expect(lineKind.get(0)).toEqual({ kind: 'implicit' });
    });

    it('an explicit // T: annotation on the line wins', () => {
        const src = 'const k = 10; // T: 10 | 20\n';
        const { virtualSource } = transformDocument(src, parse_ety(src), findImplicitDeclarations(src));
        expect(virtualSource).toBe('/** @type {10 | 20} */\nconst k = 10; // T: 10 | 20\n');
    });
});

describe('implicit base types (REAL TS service)', () => {
    const PATH = '/synthetic/implicit.js';
    const setup = source => {
        const state = createState();
        const deps = {
            connection: { sendDiagnostics: vi.fn(), console: { error: vi.fn() } },
            parse_ety,
        };
        deps.tsService = createTsService({ virtualDocs: state.virtualDocs, versions: state.versions });
        processDocument(state, deps, { uri: PATH, version: 1, getText: () => source });
        return { state, deps };
    };

    it('hovering an un-annotated `const k = 10` shows number, not the literal 10', () => {
        const { state, deps } = setup('const k = 10;\n');
        const hover = onHover(state, deps, { textDocument: { uri: PATH }, position: { line: 0, character: 6 } });
        expect(hover.contents).toContain('const k: number');
        expect(hover.range).toEqual({ start: { line: 0, character: 6 }, end: { line: 0, character: 7 } });
    });

    it('the inferred type is checked like an annotation', () => {
        const source = 'const k = 10;\n/** @type {string} */\nconst s = k;\n';
        const { state, deps } = setup(source);
        pushDiagnostics(state, deps, PATH);
        const [{ diagnostics }] = deps.connection.sendDiagnostics.mock.calls.at(-1);
        expect(diagnostics).toHaveLength(1);
        expect(diagnostics[0].message).toContain("'number' is not assignable to type 'string'");
        expect(diagnostics[0].range.start.line).toBe(2);
    });
});
