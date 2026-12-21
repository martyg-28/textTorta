import type pg from 'pg';

/**
 * A query with a client-side time limit. node-postgres supports `query_timeout` per query, but the typings
 * (`@types/pg`) do not list it. The limit abandons a query whose connection has gone silent (the server's
 * statement timeout cannot fire on a statement it never received); the pool then discards that connection.
 */
export function timedQuery(
  text: string,
  queryTimeoutMs: number | undefined,
  values?: readonly unknown[],
): pg.QueryConfig {
  const config: pg.QueryConfig & { query_timeout?: number } = { text };
  if (values !== undefined) config.values = [...values];
  if (queryTimeoutMs !== undefined) config.query_timeout = queryTimeoutMs;
  return config;
}
