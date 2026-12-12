import { createTracker, globalReferences, staticKey } from './globals.js';

/*
 * texttorta/no-console: nothing uses the global `console` except the log sink (packages/core/src/logger/
 * sink.ts). The core `no-console` rule only sees `console.<method>(...)` written out; this one sees the
 * object however it is reached, because anything printed there is outside the logger's run-time allowlist.
 *
 * It refuses:
 *   - the global `console` used as an object: `console.log(x)`, `console['log']`, `const c = console`,
 *     `c = console`, `const { log } = console` (but not `console` passed as an argument, which is how a test
 *     spies on it: `vi.spyOn(console, 'warn')`);
 *   - the same object through the global object: `globalThis.console`, `global.console`, `window.console`,
 *     `self.console`, `top.console`, `parent.console`, `frames.console`, also by string key
 *     (`globalThis['console']`), through a variable that holds the global object (`const g = globalThis;
 *     g.console.log(x)`) and through destructuring (`const { console: c } = globalThis`);
 *   - importing the console module (`import { log } from 'node:console'`, from 'console', `require(...)`).
 *
 * Limits, stated plainly (a lexical rule cannot follow these; the run-time sanitiser of the logger and code
 * review cover them): `console` itself passed as a call argument (so `fn(console)` is allowed, and anything
 * the callee does with it is unseen), the global object or the console passed through a function call, returned from a
 * function, stored in an array, an object property or a class field, or re-exported under another name; a
 * computed key that is not a string literal (`globalThis[name]`); `eval`, `new Function` and a dynamic
 * `import()`.
 */

const CONSOLE_MODULES = ['console', 'node:console'];

const WRAPPERS = new Set([
  'TSNonNullExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'ChainExpression',
]);

/** `console.x`, `const c = console`, `c = console` (through `as`, `!` and the like), not `fn(console)`. */
function usedAsObject(identifier) {
  let node = identifier;
  while (node.parent && WRAPPERS.has(node.parent.type)) node = node.parent;
  const parent = node.parent;
  if (!parent) return false;
  return (
    (parent.type === 'MemberExpression' && parent.object === node) ||
    (parent.type === 'VariableDeclarator' && parent.init === node) ||
    (parent.type === 'AssignmentExpression' && parent.right === node)
  );
}

/** @type {import('eslint').Rule.RuleModule} */
export const noConsole = {
  meta: {
    type: 'problem',
    docs: { description: 'The console is used only by the log sink.' },
    schema: [],
    messages: {
      console:
        'Do not use the console: log through the logger, or logLine / logFailure from @texttorta/core.',
    },
  },
  create(context) {
    const tracker = createTracker(context, { name: 'console', modules: CONSOLE_MODULES });
    const bindings = [];
    const members = [];
    const patterns = [];
    const report = (node) => context.report({ node, messageId: 'console' });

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
        if (CONSOLE_MODULES.includes(node.source.value)) report(node);
      },
      CallExpression(node) {
        // require('console') / require('node:console')
        const [arg] = node.arguments;
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name === 'require' &&
          arg?.type === 'Literal' &&
          CONSOLE_MODULES.includes(arg.value)
        ) {
          report(node);
        }
      },
      'Program:exit'() {
        for (const ref of globalReferences(context, 'console')) {
          if (usedAsObject(ref.identifier)) report(ref.identifier);
        }
        for (let round = 0; round < 4; round += 1) {
          for (const [id, init] of bindings) tracker.recordBinding(id, init);
        }
        for (const node of members) {
          // `console` reached through a global object; a bare `console.x` is reported as the reference.
          if (
            node.object.type === 'Identifier' &&
            node.object.name === 'console' &&
            tracker.isUndeclared(node.object)
          ) {
            continue;
          }
          if (tracker.isTarget(node)) report(node);
        }
        for (const [pattern, init] of patterns) {
          if (!tracker.isGlobalObject(init)) continue;
          for (const p of pattern.properties) {
            if (p.type === 'Property' && staticKey(p.key, p.computed) === 'console') report(p);
          }
        }
      },
    };
  },
};
