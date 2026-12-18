// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { RequestDeduplicator } from '../dedup';

describe('RequestDeduplicator', () => {
  it('returns null key for non-GET requests', () => {
    const dedup = new RequestDeduplicator();
    const req = new Request('https://example.com/api', { method: 'POST' });
    expect(dedup.getKey(req)).toBeNull();
  });

  it('returns a string key for GET requests', () => {
    const dedup = new RequestDeduplicator();
    const req = new Request('https://example.com/api');
    const key = dedup.getKey(req);
    expect(typeof key).toBe('string');
    expect(key).toContain('https://example.com/api');
  });

  it('passes through non-GET requests without deduplication', async () => {
    const dedup = new RequestDeduplicator();
    const executor = vi.fn().mockResolvedValue(new Response('ok'));
    const req = new Request('https://example.com/data', { method: 'POST' });
    await dedup.execute(req, executor);
    expect(executor).toHaveBeenCalledOnce();
  });

  it('deduplicates concurrent identical GET requests', async () => {
    const dedup = new RequestDeduplicator();
    let resolveFirst!: (r: Response) => void;
    const firstPromise = new Promise<Response>(res => { resolveFirst = res; });
    const executor = vi.fn()
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValue(new Response('second'));

    const req1 = new Request('https://example.com/resource');
    const req2 = new Request('https://example.com/resource');

    const p1 = dedup.execute(req1, executor);
    const p2 = dedup.execute(req2, executor);

    resolveFirst(new Response(JSON.stringify({ data: 'shared' }), {
      headers: { 'Content-Type': 'application/json' }
    }));

    await Promise.all([p1, p2]);
    // Executor should only be called once despite two concurrent requests
    expect(executor).toHaveBeenCalledOnce();
  });

  it('allows sequential identical GET requests (no dedup across separate calls)', async () => {
    const dedup = new RequestDeduplicator();
    const executor = vi.fn().mockImplementation(
      () => Promise.resolve(new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } }))
    );

    const req1 = new Request('https://example.com/seq');
    const req2 = new Request('https://example.com/seq');

    await dedup.execute(req1, executor);
    await dedup.execute(req2, executor);

    // Sequential calls should each trigger the executor
    expect(executor).toHaveBeenCalledTimes(2);
  });
});
