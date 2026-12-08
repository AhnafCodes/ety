// Implicit base-type inference for un-annotated declarations.
//
// A `let`/`const`/`var` statement with no `// T:` annotation whose initializer
// is a plain literal is interpreted as if it carried the literal's BASE type:
//
//     const k = 10;        ≡  const k = 10; // T: number
//     const s = 'hi';      ≡  const s = 'hi'; // T: string
//     const on = true;     ≡  const on = true; // T: boolean
//     const big = 10n;     ≡  const big = 10n; // T: bigint
//
// Without this, TypeScript gives a `const` its LITERAL type (`10`, `'hi'`),
// which is rarely what a reader of plain JavaScript means. (`let`/`var`
// already widen in TS; projecting them too keeps the rule uniform.)
//
// This module only DETECTS such declarations — syntactically, with the TS
// parser (no program, no checker). transform.js stays pure and receives the
// result as plain data: [{ line, type }] in ORIGINAL-line coordinates.
import ts from 'typescript';

// Initializer node -> base type name, or null when it is not a plain literal.
function literalBaseType(init) {
    switch (init.kind) {
        case ts.SyntaxKind.NumericLiteral: return 'number';
        case ts.SyntaxKind.BigIntLiteral: return 'bigint';
        case ts.SyntaxKind.StringLiteral:
        case ts.SyntaxKind.NoSubstitutionTemplateLiteral: return 'string';
        case ts.SyntaxKind.TrueKeyword:
        case ts.SyntaxKind.FalseKeyword: return 'boolean';
        case ts.SyntaxKind.PrefixUnaryExpression:
            // -10, +10, -10n
            if (init.operator === ts.SyntaxKind.MinusToken || init.operator === ts.SyntaxKind.PlusToken) {
                const inner = literalBaseType(init.operand);
                if (inner === 'number') return 'number';
                if (inner === 'bigint' && init.operator === ts.SyntaxKind.MinusToken) return 'bigint';
            }
            return null;
        default: return null;
    }
}

// Returns [{ line, type }] — one entry per eligible declaration, keyed by the
// ORIGINAL line its statement starts on. Eligible means:
//   - a VariableStatement (for-loop headers are not one) with exactly ONE
//     declarator — a JSDoc @type above `let a = 1, b = 'x'` would type both;
//   - an identifier binding (no destructuring) with a plain-literal initializer;
//   - no JSDoc of its own (the user's `/** @type … */` wins, as does any
//     description block we would otherwise split from its statement);
//   - the statement is the first thing on its line, so the JSDoc line
//     transform.js injects above that line actually attaches to it.
// A parse failure yields [] — inference is a nicety, never a reason to fail.
export function findImplicitDeclarations(source, fileName = 'implicit.jsx') {
    let sourceFile;
    try {
        sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX);
    } catch {
        return [];
    }
    const out = [];
    const seenLines = new Set();
    const visit = node => {
        if (ts.isVariableStatement(node)) {
            const decls = node.declarationList.declarations;
            const decl = decls.length === 1 ? decls[0] : null;
            const type = decl && ts.isIdentifier(decl.name) && decl.initializer
                ? literalBaseType(decl.initializer)
                : null;
            if (type && !(node.jsDoc?.length)) {
                const start = node.getStart(sourceFile);
                const { line, character } = sourceFile.getLineAndCharacterOfPosition(start);
                const lineStart = sourceFile.getPositionOfLineAndCharacter(line, 0);
                const firstOnLine = source.slice(lineStart, lineStart + character).trim() === '';
                if (firstOnLine && !seenLines.has(line)) {
                    seenLines.add(line);
                    out.push({ line, type });
                }
            }
            // Literal initializers contain no nested statements — nothing below.
            if (type) return;
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return out;
}
