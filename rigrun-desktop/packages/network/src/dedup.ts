// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Deduplicates concurrent identical GET requests. When multiple callers
 * request the same URL simultaneously, only one fetch is made and all
 * callers receive the same response.
 */
/**
 * Cheap, stable string digest used only to partition cache keys.
 *
 * NOT a security primitive: it exists so distinct credentials produce distinct
 * keys without storing the credential itself. Collisions are a correctness
 * concern, not a disclosure one, and FNV-1a is more than adequate for that.
 */
function hashForPartition(value: string): string {
  if (!value) return "anon";
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

export class RequestDeduplicator {
  private inflight = new Map<string, Promise<Response>>();

  /**
   * Generate a deduplication key from a Request.
   * Only GET requests are deduplicated; other methods return null.
   *
   * @param request - The Request to generate a key for.
   * @returns A string key for deduplication, or null if not deduplicable.
   */
  getKey(request: Request): string | null {
    if (request.method !== "GET") {
      return null;
    }
    // NET-F11: partition by auth context, not just URL.
    //
    // Keying on the URL alone means two in-flight GETs to the same path under
    // DIFFERENT credentials share one response — whichever arrived first. The
    // window is narrow (this is an in-flight map, cleared on settle, not a
    // persistent cache) and no caller instantiates NetworkClient today, so this
    // is a latent sharp edge rather than a live leak. It is also two lines to
    // close, and the failure it would produce — one user served another user's
    // data — is not one worth leaving to chance.
    //
    // The token is hashed rather than embedded: this key lives in a Map for the
    // life of the request, and a bearer token should not sit in a map key where
    // it can reach a heap dump or a debugger. The hash only has to partition,
    // so a cheap non-cryptographic digest is the right tool.
    const auth = request.headers.get("authorization") ?? "";
    return `GET:${hashForPartition(auth)}:${request.url}`;
  }

  /**
   * Execute a fetch with deduplication. If an identical GET request is
   * already in flight, returns the existing promise. Otherwise, starts
   * a new fetch and shares the result.
   *
   * @param request - The Request to execute.
   * @param executor - The function to perform the actual fetch.
   * @returns A Promise resolving to the cloned Response.
   */
  async execute(
    request: Request,
    executor: (req: Request) => Promise<Response>
  ): Promise<Response> {
    const key = this.getKey(request);

    // Non-deduplicable requests go straight through
    if (!key) {
      return executor(request);
    }

    // Check for an in-flight request
    const existing = this.inflight.get(key);
    if (existing) {
      // Reconstruct a fresh Response from the cached ArrayBuffer
      const cached = await (existing as unknown as Promise<{
        buffer: ArrayBuffer;
        status: number;
        statusText: string;
        headers: Headers;
      }>);
      return new Response(cached.buffer, {
        status: cached.status,
        statusText: cached.statusText,
        headers: cached.headers,
      });
    }

    // F-69: Read the response body into an ArrayBuffer so the cached
    // promise can produce a new Response for every caller. A Response
    // body is a ReadableStream that can only be consumed once; cloning
    // it after the first .json()/.text() call will throw.
    const promise = executor(request)
      .then(async (response) => {
        const buffer = await response.arrayBuffer();
        return {
          buffer,
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        };
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, promise as unknown as Promise<Response>);

    const cached = await promise;
    return new Response(cached.buffer, {
      status: cached.status,
      statusText: cached.statusText,
      headers: cached.headers,
    });
  }

  /**
   * Get the number of currently in-flight deduplicated requests.
   */
  get pendingCount(): number {
    return this.inflight.size;
  }

  /**
   * Clear all tracked in-flight requests.
   */
  clear(): void {
    this.inflight.clear();
  }
}
