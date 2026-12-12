/*
 * texttorta/no-raw-output: nothing writes to the process's standard streams except the log sink
 * (packages/core/src/logger/sink.ts). `process.stdout.write(`${error.message}`)` is how an entrypoint leaks
 * what the logger would have refused: a message, a stack, an address in a connection string. Command-line
 * entrypoints report through logLine / logFailure (@texttorta/core), which write fixed messages and a
 * scrubbed error class.
 *
 * It refuses any use of `process.stdout` or `process.stderr` (member access, bracket access, destructuring
 * `const { stderr } = process`, and `fs.writeSync(1 | 2, ...)`). The core `no-console` rule covers `console`.
 */

const STREAMS = new Set(['stdout', 'stderr']);
const isProcess = (node) =>
  (node.type === 'Identifier' && node.name === 'process') ||
  (node.type === 'MemberExpression' &&
    !node.computed &&
    node.property.type === 'Identifier' &&
    node.property.name === 'process' &&
    node.object.type === 'Identifier' &&
    node.object.name === 'globalThis');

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
    return {
      MemberExpression(node) {
        if (!isProcess(node.object)) return;
        let name;
        if (!node.computed && node.property.type === 'Identifier') name = node.property.name;
        else if (node.property.type === 'Literal' && typeof node.property.value === 'string') {
          name = node.property.value;
        }
        if (name !== undefined && STREAMS.has(name)) {
          context.report({ node, messageId: 'rawStream', data: { stream: name } });
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== 'ObjectPattern' || !node.init || !isProcess(node.init)) return;
        for (const p of node.id.properties) {
          if (
            p.type === 'Property' &&
            !p.computed &&
            p.key.type === 'Identifier' &&
            STREAMS.has(p.key.name)
          ) {
            context.report({ node: p, messageId: 'rawStream', data: { stream: p.key.name } });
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
        if (name !== 'writeSync' && name !== 'write') return;
        const fd = node.arguments[0];
        if (name === 'writeSync' && fd?.type === 'Literal' && (fd.value === 1 || fd.value === 2)) {
          context.report({ node, messageId: 'writeSync' });
        }
      },
    };
  },
};
