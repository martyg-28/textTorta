/*
 * Shared by texttorta/no-console and texttorta/no-raw-output: working out, in one file, whether an expression
 * is the global `process` or `console`, however it was reached.
 *
 * Recognised, for a global named N (`process` or `console`):
 *   - the bare identifier N when it is not declared in the file (an import of the process module under the same
 *     name is handled as an import, below);
 *   - `<global object>.N` and `<global object>['N']`, where the global object is `globalThis`, `global`,
 *     `window`, `self`, `top`, `parent` or `frames` (and a variable that holds one: `const g = globalThis`);
 *   - a variable that holds N (`const p = process`, `p = globalThis.process`);
 *   - for `process`: `require('process')` / `require('node:process')`, and a default or namespace import of
 *     those modules (`import p from 'node:process'`, `import * as p from 'process'`).
 *
 * Limits, stated plainly (a lexical rule cannot follow these): a value passed through a function call, an
 * array, an object property or a class field; a re-export under another name from a module this file does not
 * import; a computed key that is not a string literal (`globalThis[name]`); `eval` and `new Function`; a
 * dynamic `import()`. The run-time sanitiser of the logger and code review cover those; this rule keeps the
 * ordinary ways out of the codebase.
 */

export const GLOBAL_OBJECTS = new Set([
  'globalThis',
  'global',
  'window',
  'self',
  'top',
  'parent',
  'frames',
]);

/** `x!`, `x as T`, `(x)`-style wrappers removed. */
function unwrap(node) {
  let n = node;
  while (
    n &&
    (n.type === 'TSNonNullExpression' ||
      n.type === 'TSAsExpression' ||
      n.type === 'TSSatisfiesExpression' ||
      n.type === 'TSTypeAssertion' ||
      n.type === 'ChainExpression')
  ) {
    n = n.expression;
  }
  return n;
}

/** The string a non-computed identifier or a computed string literal names, else undefined. */
export function staticKey(property, computed) {
  if (!computed && property.type === 'Identifier') return property.name;
  if (property.type === 'Literal' && typeof property.value === 'string') return property.value;
  if (property.type === 'TemplateLiteral' && property.expressions.length === 0) {
    return property.quasis[0]?.value.cooked ?? undefined;
  }
  return undefined;
}

/**
 * @param {import('eslint').Rule.RuleContext} context
 * @param {{ name: string, modules: string[] }} target the global to follow and the modules that export it
 */
export function createTracker(context, target) {
  const sourceCode = context.sourceCode;
  /** Variables that hold a global object. */
  const objectVars = new Set();
  /** Variables that hold the target global itself. */
  const targetVars = new Set();

  function lookup(identifier) {
    let scope = sourceCode.getScope(identifier);
    while (scope) {
      const variable = scope.set.get(identifier.name);
      if (variable) return variable;
      scope = scope.upper;
    }
    return null;
  }

  /** Not declared anywhere in the file (a global, or a global declared by configuration). */
  function isUndeclared(identifier) {
    const variable = lookup(identifier);
    return variable === null || (variable.scope.type === 'global' && variable.defs.length === 0);
  }

  function isGlobalObject(node) {
    const n = unwrap(node);
    if (!n || n.type !== 'Identifier') return false;
    if (GLOBAL_OBJECTS.has(n.name) && isUndeclared(n)) return true;
    const variable = lookup(n);
    return variable !== null && objectVars.has(variable);
  }

  /** Does `node` evaluate to the target global? */
  function isTarget(node) {
    const n = unwrap(node);
    if (!n) return false;
    if (n.type === 'Identifier') {
      // The name alone is enough for `process`: even an import under that name is the process module.
      if (n.name === target.name) return isUndeclared(n) || target.name === 'process';
      const variable = lookup(n);
      return variable !== null && targetVars.has(variable);
    }
    if (n.type === 'MemberExpression') {
      return isGlobalObject(n.object) && staticKey(n.property, n.computed) === target.name;
    }
    if (n.type === 'CallExpression' && target.modules.length > 0) {
      const [arg] = n.arguments;
      return (
        n.callee.type === 'Identifier' &&
        n.callee.name === 'require' &&
        arg?.type === 'Literal' &&
        target.modules.includes(arg.value)
      );
    }
    return false;
  }

  /** Record `id = init` / `const id = init` when it makes a variable hold a global object or the target. */
  function recordBinding(id, init) {
    if (!id || id.type !== 'Identifier' || !init) return;
    const variable = lookup(id);
    if (variable === null) return;
    if (isTarget(init)) targetVars.add(variable);
    else if (isGlobalObject(init)) objectVars.add(variable);
  }

  /** The module is one that exports the target (`node:process`). */
  const isTargetModule = (source) => target.modules.includes(source);

  /** Record the local bindings of a default or namespace import of the target's module. */
  function recordImport(specifier) {
    const variable = lookup(specifier.local);
    if (variable !== null) targetVars.add(variable);
  }

  return { isGlobalObject, isTarget, isUndeclared, recordBinding, recordImport, isTargetModule };
}

/** The references to a global that is not declared in the file, wherever they are. */
export function globalReferences(context, name) {
  const globalScope = context.sourceCode.scopeManager.globalScope;
  if (!globalScope) return [];
  const refs = globalScope.through.filter((r) => r.identifier.name === name);
  const declared = globalScope.set.get(name);
  if (declared && declared.defs.length === 0) refs.push(...declared.references);
  return refs;
}
