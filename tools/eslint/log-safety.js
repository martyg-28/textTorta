import { URL } from 'node:url';
import { readFileSync } from 'node:fs';

/*
 * texttorta/safe-log-calls: the source-level half of the log safety rule (the other half is the type of
 * `Logger` in packages/core/src/logger).
 *
 * It looks at calls that log: `<logger>.<level>(...)` where the receiver is `console`, `log`, `logger` or
 * a member named `log` or `logger` (`app.logger`, `this.logger`), plus the helpers `logError` and
 * `logLine`. For those calls it refuses:
 *   - a message that is not a plain string literal (a variable, a call, a template literal with
 *     expressions, a concatenation) or an object in the message position (the old pino argument order);
 *   - a fields object with a spread element, a computed key, or a key outside tools/eslint/log-fields.json;
 *   - an Error (`new Error(...)`, or an identifier named err, error, e, ...) passed anywhere but as the
 *     error argument of `logError`;
 *   - extra arguments (printf-style formatting).
 *
 * Limits, stated plainly: it cannot see through an alias (`const l = app.logger; l.info(x)`), a callback or
 * a wrapper with another name, and it cannot know what a string-typed field value contains. The type of
 * `LogFields` narrows the values, the scrubber is the backstop, and code review does the rest.
 */

const allowed = new Set(
  JSON.parse(readFileSync(new URL('./log-fields.json', import.meta.url), 'utf8')),
);

const LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'log']);
const RECEIVER = /^(console|log|logger)$/;
const ERROR_NAME = /^(e|err|error|ex|exc|exception|cause|reason|failure)$/i;

/** Where the message and the fields sit, and where an error is allowed, for each kind of logging call. */
function describeCall(node) {
  const callee = node.callee;
  if (callee.type === 'Identifier') {
    if (callee.name === 'logError') return { message: 1, error: 2, fields: 3 };
    if (callee.name === 'logLine') return { message: 1, error: -1, fields: 2 };
    return null;
  }
  if (callee.type !== 'MemberExpression' || callee.computed) return null;
  if (callee.property.type !== 'Identifier' || !LEVELS.has(callee.property.name)) return null;
  const receiver = callee.object;
  const name =
    receiver.type === 'Identifier'
      ? receiver.name
      : receiver.type === 'MemberExpression' &&
          !receiver.computed &&
          receiver.property.type === 'Identifier'
        ? receiver.property.name
        : undefined;
  if (name === undefined || !RECEIVER.test(name)) return null;
  return { message: 0, error: -1, fields: 1 };
}

const looksLikeError = (node) =>
  (node.type === 'NewExpression' &&
    node.callee.type === 'Identifier' &&
    /Error$/.test(node.callee.name)) ||
  (node.type === 'Identifier' && ERROR_NAME.test(node.name));

/** @type {import('eslint').Rule.RuleModule} */
export const safeLogCalls = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Log calls take a literal message and an allowlisted fields object; never an Error, a spread or free text.',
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
    },
  },
  create(context) {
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

    function checkFields(node) {
      if (looksLikeError(node)) {
        context.report({ node, messageId: 'rawError' });
        return;
      }
      if (node.type === 'Literal' || node.type === 'TemplateLiteral') {
        context.report({ node, messageId: 'extraArguments' });
        return;
      }
      if (node.type !== 'ObjectExpression') return; // an identifier is typed LogFields by TypeScript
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
      CallExpression(node) {
        const shape = describeCall(node);
        if (shape === null) return;
        const { arguments: args } = node;
        const message = args[shape.message];
        if (message !== undefined) checkMessage(message);
        for (const [index, arg] of args.entries()) {
          if (arg.type === 'SpreadElement') {
            context.report({ node: arg, messageId: 'spreadField' });
          } else if (index === shape.error) {
            // The one place an error is allowed: logError's third argument.
          } else if (index === shape.fields) {
            checkFields(arg);
          }
        }
        const last = Math.max(shape.message, shape.error, shape.fields);
        if (args.length > last + 1) {
          context.report({ node: args[last + 1], messageId: 'extraArguments' });
        }
      },
    };
  },
};

export const allowedLogFields = [...allowed];
