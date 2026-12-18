// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P0-305, second half — a failed mermaid load must not be cached forever.
 *
 * This is the amplifier, and it is why the colour defect (see
 * `p0-305-mermaid-preview-renders.test.tsx`) presented as "mermaid previews are
 * dead" rather than "one diagram failed". `getMermaid()` writes the in-flight
 * promise into a module-level `mermaidPromise` and returns it for every later
 * call. `mermaid.initialize()` throws synchronously for an unparseable theme
 * value, inside that promise's `.then`, so the module cache ended up holding a
 * REJECTED promise — for the life of the renderer process.
 *
 * Consequences that were measured rather than reasoned about: every later
 * mermaid artifact in the session failed identically, and the Refresh button in
 * this panel's own toolbar could not clear it, because Refresh only bumps
 * `refreshKey` and re-mounts `MermaidPreview` — which calls straight back into
 * the same cached rejection.
 *
 * A cached rejection and a fresh failure are INDISTINGUISHABLE on screen, which
 * is why this test drives the loader directly rather than the component.
 *
 * Lives in its own file because it mocks the `mermaid` module, and its sibling
 * deliberately uses the real one.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const initialize = vi.fn();
const render = vi.fn();

vi.mock('mermaid', () => ({
  default: {
    initialize: (...args: unknown[]) => initialize(...args),
    render: (...args: unknown[]) => render(...args),
  },
}));

import { getMermaid } from '../content-panel-artifact';

beforeEach(() => {
  initialize.mockReset();
  render.mockReset();
});

describe('P0-305 — a failed mermaid load is not cached', () => {
  it('re-attempts after initialize() throws, and succeeds', async () => {
    // The mutation, applied and asserted: initialize throws on the first call
    // only. This is exactly what `primaryColor: 'var(--c-accent)'` did.
    let calls = 0;
    initialize.mockImplementation(() => {
      calls += 1;
      if (calls === 1) throw new Error('Unsupported color format: "var(--c-accent)"');
    });

    // What the failure DID: the first load rejects with mermaid's own message.
    await expect(getMermaid()).rejects.toThrow('Unsupported color format');
    expect(calls).toBe(1);

    // And the cache did not keep it. Under the shipped code this second call
    // returned the SAME rejected promise, `calls` stayed at 1, and every
    // mermaid artifact for the rest of the session rendered "Diagram error".
    const mod = await getMermaid();
    expect(calls).toBe(2);
    expect(mod.default).toBeDefined();

    // A successful load IS cached — the point is not to re-import on every
    // diagram, only to stop a failure becoming permanent.
    await getMermaid();
    expect(calls).toBe(2);
  });
});
