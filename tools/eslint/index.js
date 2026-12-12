import { safeLogCalls } from './log-safety.js';
import { noConsole } from './no-console.js';
import { noRawOutput } from './no-raw-output.js';

/** The repository's local ESLint plugin. Registered as `texttorta` in eslint.config.js. */
export default {
  meta: { name: 'texttorta' },
  rules: { 'safe-log-calls': safeLogCalls, 'no-raw-output': noRawOutput, 'no-console': noConsole },
};
