import { URL } from 'node:url';
import { readFileSync } from 'node:fs';

/*
 * texttorta/safe-log-calls: the source-level half of the log safety rule. The other halves are the type of
 * `Logger` and `LogFields` (packages/core/src/logger) and, above all, the run-time allowlist
 * (packages/core/src/logger/sanitize.ts), which drops unknown keys and invalid values from every log line
 * whatever this rule saw. This rule keeps the source readable and checkable; it is not what stops a leak.
 *
 * WHAT IS A LOGGER HERE. It tracks, within one file:
 *   - `console`, and any identifier named `log` or `logger`, and any member named `log` or `logger`
 *     (`app.logger`, `this.logger`);
 *   - anything imported from the logger module (`@texttorta/core`, `@texttorta/core/logging`, a relative
 *     `logger` path) that is not one of its known functions, constants or types;
 *   - any parameter or variable annotated with the exported `Logger` type, whatever its name;
 *   - results of `createLogger(...)`, `withContext(...)` and `<logger>.child(...)`, and bindings derived from
 *     any of these (`const l = logger`, `holder.sink = logger`, `{ sink: logger }`), to a fixed point.
 *
 * WHAT IT REFUSES for a call on a logger (`.trace .debug .info .warn .error .fatal .log`) or to the helpers
 * `logError`, `logLine` and `logFailure`:
 *   - a message that is not a plain string literal (a variable, a call, a template literal with expressions,
 *     a concatenation, an object in the message position);
 *   - a fields argument that is not an object literal or a call to an approved fields-builder (`logFields`,
 *     `errorFields`): a variable, `Object.assign(...)`, any other call;
 *   - in an object literal: a spread, a computed key, a key outside tools/eslint/log-fields.json, an Error;
 *   - an Error passed anywhere but as the error argument of `logError` / `logFailure`;
 *   - extra arguments (printf-style formatting), `console.dir`, `console.table` and the other console
 *     inspection methods.
 * And every way of hiding a logger or its methods, which would put the calls out of sight of these checks:
 *   - an alias (`const l = logger`, `l = logger`), a destructured method (`const { info } = logger`), an
 *     extracted method (`const i = logger.info`), a logger stored in an object (`{ sink: logger }`,
 *     `holder.sink = logger`), bracket access (`logger['info']`), `.call` / `.apply` / `.bind` of a log
 *     method, and a logger parameter whose type is not the exported `Logger`.
 *
 * Limits, stated plainly: it works on one file's syntax. A logger smuggled through another module's export
 * under an unrecognised name, a logger returned from a function it cannot see into, or an object whose
 * methods are logger methods by structure only, is not seen; the run-time allowlist covers those.
 */

const allowed = new Set(
  JSON.parse(readFileSync(new URL('./log-fields.json', import.meta.url), 'utf8')),
);

const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'log']);
const CONSOLE_INSPECT = new Set([
  'dir',
  'dirxml',
  'table',
  'assert',
  'group',
  'groupCollapsed',
  'groupEnd',
  'count',
  'countReset',
  'time',
  'timeEnd',
  'timeLog',
  'trace',
]);
const LOGGER_MODULE = /(^|\/)logger(\/(index|logging))?$|^@texttorta\/core(\/logging)?$/;
/** Modules whose lower-case value exports are loggers (the package root exports much else). */
const LOGGER_ONLY_MODULE = /(^|\/)logger(\/(index|logging))?$|^@texttorta\/core\/logging$/;
const FACTORIES = new Set(['createLogger', 'withContext']);
const BUILDERS = new Set(['logFields', 'errorFields']);
/** Where the message, the error and the fields sit for each helper; -1 means none. */
const SINKS = {
  logError: { message: 1, error: 2, fields: 3 },
  logLine: { message: 1, error: -1, fields: 2 },
  logFailure: { message: 0, error: 1, fields: -1 },
};
/** Names imported from the logger module that are functions, constants or types, not logger objects. */
const NON_LOGGER_IMPORTS = new Set([
  ...FACTORIES,
  ...BUILDERS,
  ...Object.keys(SINKS),
  'maskPhone',
  'maskEmail',
  'redactPhones',
  'sanitizeFields',
  'sanitizeMessage',
  'configIssueCodes',
  'errorClassOf',
  'writeConsoleLine',
]);
const ERROR_NAME = /^(e|err|error|ex|exc|exception|cause|reason|failure)$/i;

const looksLikeError = (node) =>
  (node.type === 'NewExpression' &&
    node.callee.type === 'Identifier' &&
    /Error$/.test(node.callee.name)) ||
  (node.type === 'Identifier' && ERROR_NAME.test(node.name));

/** A property named `log` or `logger` holds a logger the rule already tracks by that name. */
const trackedKey = (key) =>
  (key.type === 'Identifier' && /^(log|logger)$/.test(key.name)) ||
  (key.type === 'Literal' && /^(log|logger)$/.test(String(key.value)));

/** Strip `x!`, `x as T`, `x satisfies T`, `x?.y` wrappers. */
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

/** `a`, `a.b`, `a.b.c` as a string, or undefined for anything else. */
function pathOf(node) {
  const n = unwrap(node);
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'ThisExpression') return 'this';
  if (n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier') {
    const base = pathOf(n.object);
    return base === undefined ? undefined : `${base}.${n.property.name}`;
  }
  return undefined;
}

/** The name of a member's property when it is a plain identifier or a string literal. */
function propertyName(member) {
  if (!member.computed && member.property.type === 'Identifier') return member.property.name;
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  return undefined;
}

/** True for `Logger`, `Logger | undefined`, `Readonly<Logger>`, `Logger[]` is not. */
function isLoggerType(annotation) {
  const t = annotation?.typeAnnotation;
  if (!t) return false;
  const check = (type) => {
    if (type.type === 'TSTypeReference' && type.typeName.type === 'Identifier') {
      if (type.typeName.name === 'Logger') return true;
      if (type.typeName.name === 'Readonly' || type.typeName.name === 'NonNullable') {
        return type.typeArguments?.params?.some(check) ?? false;
      }
    }
    if (type.type === 'TSUnionType') return type.types.some(check);
    return false;
  };
  return check(t);
}

/** A type literal or function type that declares a logger-like method: a structural stand-in for `Logger`. */
function isStructuralLogger(annotation) {
  const t = annotation?.typeAnnotation;
  if (!t || t.type !== 'TSTypeLiteral') return false;
  return t.members.some(
    (m) =>
      (m.type === 'TSMethodSignature' ||
        (m.type === 'TSPropertySignature' &&
          m.typeAnnotation?.typeAnnotation?.type === 'TSFunctionType')) &&
      m.key?.type === 'Identifier' &&
      ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(m.key.name),
  );
}

/** @type {import('eslint').Rule.RuleModule} */
export const safeLogCalls = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Log calls take a literal message and an object literal of allowlisted fields; loggers are not aliased, destructured, stored or called indirectly.',
    },
    schema: [],
    messages: {
      nonLiteralMessage:
        'The log message must be a string literal. Put variable data in an allowlisted field instead.',
      templateMessage:
        'The log message must not be a template literal with expressions. Use a literal and an allowlisted field.',
      concatMessage:
        'The log message must not be built by concatenation. Use a literal and an allowlisted field.',
      objectFirst:
        'The message comes first: log.info("literal message", { field: value }), not an object first.',
      rawError:
        'Do not pass an Error to a logger. Use logError(logger, "literal message", error): it records the class and code only.',
      spreadField:
        'A fields object must not contain a spread element: list the allowlisted fields explicitly.',
      computedKey: 'A fields object must use plain keys, not computed ones.',
      unknownKey:
        'The key "{{key}}" is not an allowlisted log field (see tools/eslint/log-fields.json). Log an identifier, count or code instead of content.',
      extraArguments:
        'A log call takes a message and one fields object; printf-style arguments are not allowed.',
      fieldsNotLiteral:
        'Log fields must be an object literal or a call to logFields(...) or errorFields(...): a variable or a built object cannot be checked here.',
      aliasLogger:
        'Do not alias a logger: call it by its own name so the call can be checked (const l = logger hides every call on l).',
      destructuredLogger:
        'Do not destructure methods off a logger: call logger.info(...) directly so the call can be checked.',
      extractedLogMethod:
        'Do not take a log method off a logger as a value: call logger.info(...) directly so the call can be checked.',
      heldLogger:
        'Do not store a logger in an object or property: pass it as a parameter typed Logger so its calls can be checked.',
      bracketAccess:
        'Call log methods by name (logger.info), not by bracket access: a computed method cannot be checked.',
      indirectCall:
        'Do not call a log method through .call, .apply or .bind: call logger.info(...) directly so the call can be checked.',
      loggerParamType:
        'A logger parameter must be typed with the exported Logger type, not another or a structural type.',
      consoleInspect:
        'console.{{method}} prints arbitrary objects. Use the logger with an allowlisted fields object.',
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const loggerNames = new Set(); // identifiers that hold a logger
    const methodNames = new Set(); // identifiers that hold a log method
    const loggerPaths = new Set(); // 'holder.sink' style paths that hold a logger
    const namespaces = new Set(); // `import * as ns from '<logger module>'`
    const importedFns = new Map(); // local name -> imported name, for helpers imported under an alias

    const isConsole = (n) => unwrap(n).type === 'Identifier' && unwrap(n).name === 'console';

    /** Is `node` an expression that evaluates to a logger (or console)? */
    function isLogger(node) {
      const n = unwrap(node);
      if (!n) return false;
      switch (n.type) {
        case 'Identifier':
          return loggerNames.has(n.name) || /^(log|logger|console)$/.test(n.name);
        case 'MemberExpression': {
          const name = propertyName(n);
          if (name === 'log' || name === 'logger') return true;
          const path = pathOf(n);
          return path !== undefined && loggerPaths.has(path);
        }
        case 'CallExpression': {
          const callee = unwrap(n.callee);
          if (
            callee.type === 'Identifier' &&
            FACTORIES.has(importedFns.get(callee.name) ?? callee.name)
          ) {
            return true;
          }
          if (
            callee.type === 'MemberExpression' &&
            callee.object.type === 'Identifier' &&
            namespaces.has(callee.object.name) &&
            FACTORIES.has(propertyName(callee) ?? '')
          ) {
            return true;
          }
          return (
            callee.type === 'MemberExpression' &&
            propertyName(callee) === 'child' &&
            isLogger(callee.object)
          );
        }
        case 'ConditionalExpression':
          return isLogger(n.consequent) || isLogger(n.alternate);
        case 'LogicalExpression':
          return isLogger(n.left) || isLogger(n.right);
        default:
          return false;
      }
    }

    /** A bare reference to an existing logger (not a call that makes or derives one). */
    const isLoggerReference = (node) => {
      const n = unwrap(node);
      return n.type !== 'CallExpression' && isLogger(n);
    };

    /** `logger.info` as a value: the log method itself. */
    function isLogMethodValue(node) {
      const n = unwrap(node);
      if (n.type === 'Identifier') return methodNames.has(n.name);
      if (n.type !== 'MemberExpression' || !isLogger(n.object)) return false;
      const name = propertyName(n);
      return name === undefined ? n.computed : LEVELS.has(name) || CONSOLE_INSPECT.has(name);
    }

    function walk(node, visit) {
      if (!node || typeof node.type !== 'string') return;
      visit(node);
      for (const key of sourceCode.visitorKeys[node.type] ?? []) {
        const child = node[key];
        if (Array.isArray(child)) for (const c of child) walk(c, visit);
        else walk(child, visit);
      }
    }

    function patternNames(pattern, into) {
      if (!pattern) return;
      switch (pattern.type) {
        case 'Identifier':
          into.push(pattern.name);
          break;
        case 'ObjectPattern':
          for (const p of pattern.properties) {
            patternNames(p.type === 'RestElement' ? p.argument : p.value, into);
          }
          break;
        case 'ArrayPattern':
          for (const p of pattern.elements) patternNames(p, into);
          break;
        case 'AssignmentPattern':
          patternNames(pattern.left, into);
          break;
        case 'RestElement':
          patternNames(pattern.argument, into);
          break;
        default:
      }
    }

    /**
     * One pass over the file, either collecting bindings (report = null) or, on the final pass, reporting.
     * Returns true if the collection pass learned something new.
     */
    function pass(program, report) {
      let learned = false;
      const learnLogger = (name) => {
        if (!loggerNames.has(name)) {
          loggerNames.add(name);
          learned = true;
        }
      };
      const learnMethod = (name) => {
        if (!methodNames.has(name)) {
          methodNames.add(name);
          learned = true;
        }
      };
      const learnPath = (path) => {
        if (path !== undefined && !loggerPaths.has(path)) {
          loggerPaths.add(path);
          learned = true;
        }
      };
      walk(program, (node) => {
        switch (node.type) {
          case 'ImportDeclaration': {
            if (!LOGGER_MODULE.test(String(node.source.value))) break;
            for (const spec of node.specifiers) {
              const local = spec.local.name;
              if (spec.type === 'ImportNamespaceSpecifier') {
                namespaces.add(local);
              } else if (node.importKind !== 'type' && spec.importKind !== 'type') {
                const imported = spec.imported?.name ?? local;
                importedFns.set(local, imported);
                const pascalOrConstant = /^[A-Z]/.test(imported);
                if (
                  LOGGER_ONLY_MODULE.test(String(node.source.value)) &&
                  !NON_LOGGER_IMPORTS.has(imported) &&
                  !pascalOrConstant
                ) {
                  loggerNames.add(local);
                }
              }
            }
            break;
          }
          case 'VariableDeclarator': {
            const id = node.id;
            if (id.type === 'Identifier' && isLoggerType(id.typeAnnotation)) learnLogger(id.name);
            if (!node.init) break;
            const init = unwrap(node.init);
            if (id.type === 'Identifier') {
              if (isLogger(init)) {
                learnLogger(id.name);
                if (report && isLoggerReference(init)) {
                  report(node, 'aliasLogger');
                }
              } else if (isLogMethodValue(init)) {
                learnMethod(id.name);
                if (report) report(node, 'extractedLogMethod');
              } else if (
                init.type === 'CallExpression' &&
                unwrap(init.callee).type === 'MemberExpression' &&
                propertyName(unwrap(init.callee)) === 'bind' &&
                isLogMethodValue(unwrap(init.callee).object)
              ) {
                learnMethod(id.name); // the .bind call itself is reported where it is made
              } else if (init.type === 'ObjectExpression') {
                for (const p of init.properties) {
                  if (p.type === 'Property' && !trackedKey(p.key) && isLogger(p.value)) {
                    const key = p.key.type === 'Identifier' ? p.key.name : String(p.key.value);
                    learnPath(`${id.name}.${key}`);
                    if (report) report(p, 'heldLogger');
                  }
                }
              }
            } else if (id.type === 'ObjectPattern' || id.type === 'ArrayPattern') {
              if (isLoggerReference(init)) {
                const names = [];
                patternNames(id, names);
                for (const name of names) learnMethod(name);
                if (report) report(node, 'destructuredLogger');
              }
            }
            break;
          }
          case 'AssignmentExpression': {
            if (node.operator !== '=') break;
            const left = unwrap(node.left);
            const right = unwrap(node.right);
            if (left.type === 'Identifier') {
              if (isLoggerReference(right)) {
                learnLogger(left.name);
                if (report) report(node, 'aliasLogger');
              } else if (isLogMethodValue(right)) {
                learnMethod(left.name);
                if (report) report(node, 'extractedLogMethod');
              }
            } else if (
              left.type === 'MemberExpression' &&
              !trackedKey(left.property) &&
              isLoggerReference(right)
            ) {
              learnPath(pathOf(left));
              if (report) report(node, 'heldLogger');
            }
            break;
          }
          case 'Property': {
            // `{ sink: logger }` anywhere (not only in a declaration): the logger is being stored.
            if (
              report &&
              node.parent?.type === 'ObjectExpression' &&
              node.parent.parent?.type !== 'VariableDeclarator' &&
              !trackedKey(node.key) &&
              isLoggerReference(node.value)
            ) {
              report(node, 'heldLogger');
            }
            break;
          }
          case 'FunctionDeclaration':
          case 'FunctionExpression':
          case 'ArrowFunctionExpression':
          case 'TSDeclareFunction': {
            for (const param of node.params) {
              const p = param.type === 'AssignmentPattern' ? param.left : param;
              if (p.type !== 'Identifier') continue;
              if (isLoggerType(p.typeAnnotation)) learnLogger(p.name);
              else if (report && p.typeAnnotation) {
                // Only the exported Logger type: not a structural look-alike, not another logger class.
                if (isStructuralLogger(p.typeAnnotation) || /^(log|logger)$/.test(p.name)) {
                  report(p, 'loggerParamType');
                }
              }
            }
            break;
          }
          default:
        }
      });
      return learned;
    }

    /** Where the message and the fields sit for a call, or null if the call is not a logging call. */
    function describeCall(node) {
      const callee = unwrap(node.callee);
      let name;
      if (callee.type === 'Identifier') name = importedFns.get(callee.name) ?? callee.name;
      else if (
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        namespaces.has(callee.object.name)
      ) {
        name = propertyName(callee);
      }
      if (name !== undefined && Object.hasOwn(SINKS, name)) {
        return { ...SINKS[name], skip: 0, sink: name };
      }
      if (name === 'withContext') return { message: -1, error: -1, fields: 1, skip: 0, sink: name };
      if (callee.type !== 'MemberExpression') {
        return callee.type === 'Identifier' && methodNames.has(callee.name)
          ? { message: 0, error: -1, fields: 1, skip: 0, method: true }
          : null;
      }
      // logger.child(fields)
      if (isLogger(callee.object) && propertyName(callee) === 'child') {
        return { message: -1, error: -1, fields: 0, skip: 0, sink: 'child' };
      }
      // logger.info.call(this, ...), .apply, .bind
      const inner = unwrap(callee.object);
      const viaName = propertyName(callee);
      if (
        (viaName === 'call' || viaName === 'apply' || viaName === 'bind') &&
        isLogMethodValue(inner)
      ) {
        return {
          message: 1,
          error: -1,
          fields: 2,
          skip: 0,
          indirect: true,
          apply: viaName === 'apply',
        };
      }
      if (!isLogger(callee.object)) return null;
      const method = propertyName(callee);
      if (method === undefined) {
        // logger[expr](...)
        return callee.computed
          ? { message: 0, error: -1, fields: 1, skip: 0, bracket: true }
          : null;
      }
      if (isConsole(callee.object) && CONSOLE_INSPECT.has(method) && !LEVELS.has(method)) {
        return { inspect: method };
      }
      if (!LEVELS.has(method)) return null;
      return {
        message: 0,
        error: -1,
        fields: 1,
        skip: 0,
        bracket: callee.computed,
      };
    }

    function checkMessage(node) {
      if (node.type === 'Literal' && typeof node.value === 'string') return;
      if (node.type === 'TemplateLiteral') {
        if (node.expressions.length === 0) return;
        context.report({ node, messageId: 'templateMessage' });
      } else if (node.type === 'BinaryExpression' && node.operator === '+') {
        context.report({ node, messageId: 'concatMessage' });
      } else if (node.type === 'ObjectExpression') {
        context.report({ node, messageId: 'objectFirst' });
      } else if (looksLikeError(node)) {
        context.report({ node, messageId: 'rawError' });
      } else {
        context.report({ node, messageId: 'nonLiteralMessage' });
      }
    }

    function isBuilderCall(node) {
      if (node.type !== 'CallExpression') return false;
      const callee = unwrap(node.callee);
      if (callee.type === 'Identifier')
        return BUILDERS.has(importedFns.get(callee.name) ?? callee.name);
      return (
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        namespaces.has(callee.object.name) &&
        BUILDERS.has(propertyName(callee) ?? '')
      );
    }

    function checkFields(arg) {
      const node = unwrap(arg);
      if (looksLikeError(node)) {
        context.report({ node, messageId: 'rawError' });
        return;
      }
      if (node.type === 'Literal' || node.type === 'TemplateLiteral') {
        context.report({ node, messageId: 'extraArguments' });
        return;
      }
      if (node.type === 'Identifier' && node.name === 'undefined') return;
      if (isBuilderCall(node)) return;
      if (node.type !== 'ObjectExpression') {
        context.report({ node, messageId: 'fieldsNotLiteral' });
        return;
      }
      for (const property of node.properties) {
        if (property.type === 'SpreadElement') {
          context.report({ node: property, messageId: 'spreadField' });
          continue;
        }
        if (property.type !== 'Property') continue;
        let key;
        if (!property.computed && property.key.type === 'Identifier') key = property.key.name;
        else if (property.key.type === 'Literal') key = String(property.key.value);
        else {
          context.report({ node: property, messageId: 'computedKey' });
          continue;
        }
        if (!allowed.has(key)) {
          context.report({ node: property.key, messageId: 'unknownKey', data: { key } });
        }
        if (looksLikeError(property.value)) {
          context.report({ node: property.value, messageId: 'rawError' });
        }
      }
    }

    return {
      Program(program) {
        // Bindings first (to a fixed point: `const a = logger; const b = a;`), then one reporting pass.
        for (let i = 0; i < 6; i += 1) if (!pass(program, null)) break;
        pass(program, (node, messageId) => context.report({ node, messageId }));
      },
      CallExpression(node) {
        const shape = describeCall(node);
        if (shape === null) return;
        if (shape.inspect !== undefined) {
          context.report({ node, messageId: 'consoleInspect', data: { method: shape.inspect } });
          return;
        }
        if (shape.indirect) {
          context.report({ node, messageId: 'indirectCall' });
          if (shape.apply) return; // the arguments are an array: nothing more to check
        }
        if (shape.bracket) context.report({ node: node.callee, messageId: 'bracketAccess' });
        const { arguments: args } = node;
        const message = shape.message >= 0 ? args[shape.message] : undefined;
        if (message !== undefined) {
          // logLine(level, message, ...): the level is argument 0 and is not checked here.
          checkMessage(message);
        }
        for (const [index, arg] of args.entries()) {
          if (arg.type === 'SpreadElement') {
            context.report({ node: arg, messageId: 'spreadField' });
          } else if (index === shape.error) {
            // The one place an error is allowed: the error argument of logError / logFailure.
          } else if (index === shape.fields) {
            checkFields(arg);
          }
        }
        if (shape.sink === 'child' || shape.sink === 'withContext') return;
        const last = Math.max(shape.message, shape.error, shape.fields);
        if (args.length > last + 1) {
          context.report({ node: args[last + 1], messageId: 'extraArguments' });
        }
      },
    };
  },
};

export const allowedLogFields = [...allowed];
