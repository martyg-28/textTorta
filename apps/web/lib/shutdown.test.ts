import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { installShutdownHooks } from './shutdown';

describe('installShutdownHooks (QA-06)', () => {
  it('begins the shutdown once on SIGTERM and does not exit the process itself', () => {
    const proc = new EventEmitter() as unknown as NodeJS.Process;
    const close = vi.fn(() => Promise.resolve());
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    installShutdownHooks(proc, close);
    proc.emit('SIGTERM');
    proc.emit('SIGTERM');
    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('also begins it on SIGINT, and a failing close is logged, not thrown', async () => {
    const proc = new EventEmitter() as unknown as NodeJS.Process;
    const close = vi.fn(() => Promise.reject(new Error('boom')));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    installShutdownHooks(proc, close);
    proc.emit('SIGINT');
    await new Promise((r) => setImmediate(r));
    expect(close).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });
});
