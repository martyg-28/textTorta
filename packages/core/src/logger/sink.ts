/*
 * The one place that writes a log line to the console. Edge-safe (no Node imports): the edge proxy and the
 * start-up check use it through `logLine`; the pino logger writes to a file descriptor instead. The lint
 * configuration bans `console` and `process.stdout/stderr.write` everywhere else.
 */

export function writeConsoleLine(level: 'info' | 'warn' | 'error', line: string): void {
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}
