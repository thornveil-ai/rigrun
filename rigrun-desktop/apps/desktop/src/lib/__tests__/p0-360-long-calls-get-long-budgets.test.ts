/**
 * FINISH.md P0-360 / P0-361 — a call whose server side is slow must say so.
 *
 * 51A drove a packaged build and found two features that could NEVER work,
 * both for the same reason and each for the want of one argument:
 *
 *   - `fetchAgenticGate` inherited apiFetch's DEFAULT_TIMEOUT_MS of 30 s
 *     against an endpoint that probes engines and runs a completion against
 *     each. Measured: 30 s budget -> TimeoutError at 30,014 ms; 120 s budget
 *     -> 200 `ready:true` at 60,031 ms. Build (agentic), the review gate, the
 *     orchestrator run and `content-panel-build` were all dead behind it.
 *   - `modelStore.pullModel` streamed a multi-GB download through the same
 *     30 s default. Measured: 68 % / 2.3 GB, then silence, and the engine
 *     logged `POST "/api/pull" 200 29.9959155s`.
 *
 * WHY THIS TEST ASSERTS OPTIONS AND NOT ELAPSED TIME, which is the whole
 * lesson of the row. Both defects were invisible to the entire test suite AND
 * to five prior packaged waves, because **both need a slow real dependency to
 * appear**: a fast stub always returns well under 30 s, so a behavioural test
 * with a mocked backend passes identically with the bug and without it. The
 * only thing that distinguishes them at unit speed is the request OPTION, so
 * that is what is pinned.
 *
 * This is deliberately narrow. The general instrument — every apiFetch call
 * site whose server-side budget exceeds the default, or whose body is a
 * stream — is P0-362, and it wants a cross-module pin against the Go
 * `context.WithTimeout` literal rather than a hand-maintained list.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const apiFetch = vi.fn();
const apiFetchRaw = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetch(...args),
    apiFetchRaw: (...args: unknown[]) => apiFetchRaw(...args),
  };
});

describe('P0-360 — a long server call is given a long client budget', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    apiFetchRaw.mockReset();
  });

  it('fetchAgenticGate asks for more than the 30s default', async () => {
    apiFetch.mockResolvedValue({ ready: true });
    const { fetchAgenticGate } = await import('@/features/orchestrator/api');

    await fetchAgenticGate();

    expect(apiFetch).toHaveBeenCalledTimes(1);
    const opts = apiFetch.mock.calls[0][1] as { timeoutMs?: number } | undefined;

    expect(
      opts?.timeoutMs,
      'the agentic gate probes engines and runs a completion against each — ' +
        'the server budgets 90s for that work. Without an explicit timeoutMs ' +
        'this inherits 30s and the gate can never open, which takes Build ' +
        '(agentic), the review gate, the orchestrator run and ' +
        'content-panel-build with it (P0-360).',
    ).toBeGreaterThan(30_000);
  });

  it('the budget clears the server’s own, rather than matching it', async () => {
    apiFetch.mockResolvedValue({ ready: true });
    const { fetchAgenticGate } = await import('@/features/orchestrator/api');

    await fetchAgenticGate();
    const opts = apiFetch.mock.calls[0][1] as { timeoutMs?: number } | undefined;

    // The server budgets 90s for its inner work. A client deadline EQUAL to
    // the server's is a race the client loses — it can only ever cut off a
    // request that was about to succeed.
    expect(
      opts?.timeoutMs,
      'a client deadline equal to the server’s inner budget is a race the ' +
        'client loses; it must clear it',
    ).toBeGreaterThan(90_000);
  });
});
