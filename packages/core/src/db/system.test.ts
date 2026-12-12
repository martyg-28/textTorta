import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DatabaseUnavailableError } from './errors';
import { createSystemApi } from './system';

interface Recorded {
  text: string;
  values: unknown[] | undefined;
}

/** A pool whose client records every statement and answers like a successful system call. */
function recordingPool(): { pool: pg.Pool; queries: Recorded[]; released: unknown[] } {
  const queries: Recorded[] = [];
  const released: unknown[] = [];
  const client = {
    on: () => client,
    removeListener: () => client,
    release: (arg?: unknown) => {
      released.push(arg);
    },
    query: (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (text === 'COMMIT') return Promise.resolve({ command: 'COMMIT', rows: [] });
      if (text.startsWith('select o_user_id')) {
        return Promise.resolve({
          command: 'SELECT',
          rows: [
            {
              o_user_id: 'id',
              o_email: 'a@example.com',
              o_email_verified: true,
              o_sessions_valid_after_ms: '-Infinity',
            },
          ],
        });
      }
      return Promise.resolve({ command: 'SELECT', rows: [] });
    },
  };
  const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  return { pool, queries, released };
}

const TIMEOUTS = {
  lockTimeoutMs: 1234,
  idleInTransactionTimeoutMs: 5678,
  statementTimeoutMs: 9012,
};

describe('G5: system calls run in a transaction with local timeouts', () => {
  it('BEGIN, set the three timeouts transaction-locally, run the function, COMMIT', async () => {
    const { pool, queries, released } = recordingPool();
    await createSystemApi(pool, TIMEOUTS).getUser('u');
    expect(queries.map((l) => l.text.replace(/\s+/g, ' ').slice(0, 24))).toEqual([
      'BEGIN',
      "select set_config('lock_",
      'select o_user_id, o_emai',
      'COMMIT',
    ]);
    const settings = queries[1] as Recorded;
    expect(settings.text).toContain("set_config('lock_timeout', $1, true)");
    expect(settings.text).toContain("set_config('statement_timeout', $3, true)");
    expect(settings.text).toContain("set_config('idle_in_transaction_session_timeout', $2, true)");
    expect(settings.values).toEqual(['1234', '5678', '9012']);
    expect(released).toEqual([undefined]);
  });

  it('rolls back and releases the connection when the function fails', async () => {
    const { pool, queries, released } = recordingPool();
    const failing = {
      connect: async () => {
        const client = (await pool.connect()) as unknown as {
          query: (t: string, v?: unknown[]) => Promise<unknown>;
        };
        const original = client.query;
        client.query = (t, v) =>
          t.startsWith('select o_user_id') ? Promise.reject(new Error('boom')) : original(t, v);
        return client;
      },
    } as unknown as pg.Pool;
    await expect(createSystemApi(failing, TIMEOUTS).getUser('u')).rejects.toThrow('boom');
    expect(queries.at(-1)?.text).toBe('ROLLBACK');
    expect(released).toEqual([undefined]);
  });

  it('a pool that cannot give a connection is DatabaseUnavailableError', async () => {
    const pool = {
      connect: () => Promise.reject(new Error('timeout exceeded when trying to connect')),
    } as unknown as pg.Pool;
    const error = await createSystemApi(pool, TIMEOUTS)
      .getUser('u')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect((error as Error).message).not.toContain('timeout exceeded');
  });
});
