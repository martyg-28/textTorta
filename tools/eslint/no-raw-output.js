import { createTracker, staticKey } from './globals.js';

/*
 * texttorta/no-raw-output: nothing writes to the process's standard streams except the log sink
 * (packages/core/src/logger/sink.ts). `process.stdout.write(`${error.message}`)` is how an entrypoint leaks
 * what the logger would have refused: a message, a stack, an address in a connection string. Command-line
 * entrypoints report through logLine / logFailure (@texttorta/core), which write fixed messages and a
 * scrubbed error class. texttorta/no-console is the matching rule for `console`.
 *
 * It refuses any use of `process.stdout` or `process.stderr`:
 *   - member access, dotted or by string key (`process.stdout`, `process['stderr']`), also through the global
 *     object (`globalThis.process.stdout`, `global.process`, `window.process`);
 *   - through a variable that holds the process (`const p = process; p.stdout.write(...)`, `p = process`);
 *   - destructuring (`const { stderr } = process`, `const { stdout } = p`);
 *   - `import { stdout, stderr } from 'node:process'` (or 'process'), `export { stdout } from 'node:process'`,
 *     a default or namespace import of those modules used as `p.stdout`, and `require('node:process')`;
 *   - `fs.writeSync(1 | 2, ...)` with a literal file descriptor.
 *
 * Limits, stated plainly (a lexical rule cannot follow these; the run-time sanitiser of the logger and code
 * review cover them): the process or one of its streams passed through a function call, returned from a
 * function, stored in an array, an object property or a class field, or re-exported under another name; a
 * file descriptor held in a variable (`fs.writeSync(fd, ...)`); a computed key that is not a string literal;
 * `eval`, `new Function` and a dynamic `import()`.
 */

const STREAMS = new Set(['stdout', 'stderr']);
const PROCESS_MODULES = ['process', 'node:process'];

/** @type {import('eslint').Rule.RuleModule} */
export const noRawOutput = {
  meta: {
    type: 'problem',
    docs: { description: 'Standard streams are written only by the log sink.' },
    schema: [],
    messages: {
      rawStream:
        'Do not use process.{{stream}}: report through logLine or logFailure from @texttorta/core (fixed message, scrubbed error class).',
      writeSync:
        'Do not write to file descriptor 1 or 2 directly: report through logLine or logFailure from @texttorta/core.',
    },
  },
  create(context) {
    const tracker = createTracker(context, { name: 'process', modules: PROCESS_MODULES });
    const bindings = [];
    const members = [];
    const patterns = [];

    return {
      VariableDeclarator(node) {
        if (node.init) {
          bindings.push([node.id, node.init]);
          if (node.id.type === 'ObjectPattern') patterns.push([node.id, node.init]);
        }
      },
      AssignmentExpression(node) {
        bindings.push([node.left, node.right]);
        if (node.left.type === 'ObjectPattern') patterns.push([node.left, node.right]);
      },
      MemberExpression(node) {
        members.push(node);
      },
      ImportDeclaration(node) {
        if (!tracker.isTargetModule(node.source.value)) return;
        for (const s of node.specifiers) {
          if (s.type === 'ImportSpecifier') {
            const name = s.imported.type === 'Identifier' ? s.imported.name : s.imported.value;
            if (STREAMS.has(name)) {
              context.report({ node: s, messageId: 'rawStream', data: { stream: name } });
            }
          } else {
            tracker.recordImport(s);
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (!node.source || !tracker.isTargetModule(node.source.value)) return;
        for (const s of node.specifiers) {
          const name = s.local.type === 'Identifier' ? s.local.name : s.local.value;
          if (STREAMS.has(name)) {
            context.report({ node: s, messageId: 'rawStream', data: { stream: name } });
          }
        }
      },
      CallExpression(node) {
        const callee = node.callee;
        const name =
          callee.type === 'Identifier'
            ? callee.name
            : callee.type === 'MemberExpression' && callee.property.type === 'Identifier'
              ? callee.property.name
              : undefined;
        if (name !== 'writeSync') return;
        const fd = node.arguments[0];
        if (fd?.type === 'Literal' && (fd.value === 1 || fd.value === 2)) {
          context.report({ node, messageId: 'writeSync' });
        }
      },
      'Program:exit'() {
        // Which variables hold the process, to a fixed point (a variable may be declared after a function
        // that uses it, and one alias may come from another).
        for (let round = 0; round < 4; round += 1) {
          for (const [id, init] of bindings) tracker.recordBinding(id, init);
        }
        for (const node of members) {
          if (!tracker.isTarget(node.object)) continue;
          const name = staticKey(node.property, node.computed);
          if (name !== undefined && STREAMS.has(name)) {
            context.report({ node, messageId: 'rawStream', data: { stream: name } });
          }
        }
        for (const [pattern, init] of patterns) {
          if (!tracker.isTarget(init)) continue;
          for (const p of pattern.properties) {
            if (p.type !== 'Property') continue;
            const name = staticKey(p.key, p.computed);
            if (name !== undefined && STREAMS.has(name)) {
              context.report({ node: p, messageId: 'rawStream', data: { stream: name } });
            }
          }
        }
      },
    };
  },
};
