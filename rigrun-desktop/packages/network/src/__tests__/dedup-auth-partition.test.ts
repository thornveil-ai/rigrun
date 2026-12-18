// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { RequestDeduplicator } from '../dedup';

const dedup = new RequestDeduplicator();

function get(url: string, auth?: string): Request {
  return new Request(url, {
    method: 'GET',
    headers: auth ? { authorization: auth } : {},
  });
}

// Keying on URL alone let two in-flight GETs under DIFFERENT credentials share
// one response — whichever arrived first. Narrow window, but the failure it
// produces is one user served another user's data.
describe('deduplication key', () => {
  it('separates identical URLs under different credentials', () => {
    const a = dedup.getKey(get('https://x/api/me', 'Bearer alice'));
    const b = dedup.getKey(get('https://x/api/me', 'Bearer bob'));
    expect(a).not.toBe(b);
  });

  it('still shares a request between identical credentials', () => {
    const a = dedup.getKey(get('https://x/api/me', 'Bearer alice'));
    const b = dedup.getKey(get('https://x/api/me', 'Bearer alice'));
    expect(a).toBe(b);
  });

  it('separates an authenticated request from an anonymous one', () => {
    expect(dedup.getKey(get('https://x/api/me', 'Bearer alice')))
      .not.toBe(dedup.getKey(get('https://x/api/me')));
  });

  it('still separates different URLs', () => {
    expect(dedup.getKey(get('https://x/a', 'Bearer alice')))
      .not.toBe(dedup.getKey(get('https://x/b', 'Bearer alice')));
  });

  it('does not put the raw token in the key', () => {
    const key = dedup.getKey(get('https://x/api/me', 'Bearer super-secret-token'));
    // The key outlives the request inside a Map; a bearer token should not be
    // sitting in it where a heap dump or debugger can read it.
    expect(key).not.toContain('super-secret-token');
  });

  it('still refuses to deduplicate non-GET requests', () => {
    const post = new Request('https://x/api/me', { method: 'POST' });
    expect(dedup.getKey(post)).toBeNull();
  });
});
