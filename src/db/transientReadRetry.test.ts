import { describe, expect, it, vi } from 'vitest';
import { retryTransientDatabaseRead } from './transientReadRetry.js';

describe('retryTransientDatabaseRead', () => {
  it('retries a transient connection drop and returns the read result', async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }))
      .mockResolvedValue('authoritative state');
    const delay = vi.fn(async () => undefined);

    await expect(retryTransientDatabaseRead(read, { delay })).resolves.toBe('authoritative state');
    expect(read).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledOnce();
  });

  it('recognizes the node-postgres connection-timeout termination and retries the read', async () => {
    const read = vi.fn()
      .mockRejectedValueOnce(new Error('Connection terminated due to connection timeout'))
      .mockResolvedValue('recovered state');

    await expect(retryTransientDatabaseRead(read, { delay: async () => undefined })).resolves.toBe('recovered state');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not retry conflicts or SQL errors', async () => {
    const error = Object.assign(new Error('constraint violation'), { code: '23505' });
    const read = vi.fn().mockRejectedValue(error);

    await expect(retryTransientDatabaseRead(read, { delay: async () => undefined })).rejects.toBe(error);
    expect(read).toHaveBeenCalledOnce();
  });

  it('stops after the bounded number of attempts', async () => {
    const error = Object.assign(new Error('connection lost'), { code: 'ECONNRESET' });
    const read = vi.fn().mockRejectedValue(error);

    await expect(retryTransientDatabaseRead(read, { attempts: 3, delay: async () => undefined })).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(3);
  });
});
