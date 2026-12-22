import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), 'main.ts');

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run the worker with tsx and a minimal environment; optionally signal it once it has started. */
function runWorker(
  env: Record<string, string>,
  signalAfterStart?: NodeJS.Signals,
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', entry], {
      env: { PATH: process.env.PATH ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let signalled = false;
    const guard = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker did not finish in time\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 20_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (signalAfterStart && !signalled && stdout.includes('worker started')) {
        signalled = true;
        child.kill(signalAfterStart);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(guard);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('worker process', () => {
  it('logs a start line and exits 0 on SIGTERM', async () => {
    const result = await runWorker(
      {
        TT_ENV: 'test',
        DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db',
        DATABASE_URL_SYSTEM: 'postgres://s:p@127.0.0.1:5432/db',
      },
      'SIGTERM',
    );
    expect(result.code).toBe(0);
    const lines = result.stdout
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { msg: string });
    expect(lines.map((l) => l.msg)).toEqual([
      'LIVE_SENDING_ENABLED must have the same value for web and worker',
      'worker started',
      'worker stopping',
      'worker stopped',
    ]);
  });

  it('warns at startup with the value of LIVE_SENDING_ENABLED', async () => {
    for (const value of ['false', 'true']) {
      const result = await runWorker(
        {
          TT_ENV: 'test',
          DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/db',
          DATABASE_URL_SYSTEM: 'postgres://s:p@127.0.0.1:5432/db',
          MESSAGING_PROVIDER: 'sandbox',
          LIVE_SENDING_ENABLED: value,
        },
        'SIGTERM',
      );
      expect(result.code).toBe(0);
      const [first] = result.stdout.split('\n');
      expect(JSON.parse(first ?? '')).toMatchObject({
        level: 'warn',
        live_sending_enabled: value === 'true',
      });
    }
  });

  it('exits non-zero with a clear message when config is missing', async () => {
    const result = await runWorker({});
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('TT_ENV: missing');
    expect(result.stderr).toContain('DATABASE_URL: missing');
    expect(result.stdout).not.toContain('worker started');
  });
});
