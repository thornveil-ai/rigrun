// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1281 — `suppressErrorToast` is REMOVED, not documented.
 *
 * WHY THIS ROW EXISTS. Wave 56 added two options to shared primitives in one
 * wave and named the risk in the same breath: *"`fast=1` and
 * `suppressErrorToast` are both new options on shared primitives, and options
 * on primitives are how a second front door gets built one caller at a time."*
 * The instruction to the next lane was to settle them while each had ONE
 * caller. This is that settlement for the TypeScript half.
 *
 * WHAT `suppressErrorToast` WAS. `apiFetch` toasts every response >= 500. Its
 * one caller — `imagegenStore.fetchProviders` — renders the same refusal in a
 * panel, and the 2026-09-15 audit photographed that sentence on screen three
 * times at once, the third copy covering the Generate button it was explaining.
 * The flag turned the toast off for that one call.
 *
 * WHY THE FLAG WAS THE WRONG SHAPE. It made correctness opt-in: every future
 * panel that renders its own failure has to remember to pass it, and the one
 * that forgets produces the same defect again. And the thing being suppressed
 * was never a server ERROR. `ProblemCapabilityUnavailable` answers **501** on
 * purpose — `go-server/internal/httputil/problems_capability.go` argues the
 * choice in full, including *"503 says try again shortly. Nothing about waiting
 * will make an unconfigured backend appear"* — and its sentence is the one the
 * audit named the best in the product. A designed refusal that names its own
 * remedy is an ANSWER, and a red toast is the wrong surface for it no matter
 * which caller asked.
 *
 * So the rule now keys on what the SERVER said rather than on what the caller
 * remembered to pass, and there is no option. That is the only version of it
 * that is also true for callers not yet written.
 *
 * WHY THE URN IS PINNED TO THE GO SOURCE. Same reason as
 * `p0-462-the-server-explanation-survives-transport.test.ts`: a fixture that
 * invents a shape proves nothing about the shape the server sends, and this is
 * a cross-module contract with no other gate on it. If the URN moves in Go,
 * this fails rather than silently protecting nothing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { apiFetch } from '@/lib/api';
import { useToastStore } from '@/stores/toastStore';

// src/lib/__tests__ -> src/lib -> src -> desktop -> apps -> rigrun-desktop -> rigrun
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..', '..');

/** The URN, read from the server that writes it. */
function capabilityUrnFromGo(): string {
  const src = readFileSync(
    join(REPO_ROOT, 'go-server', 'internal', 'httputil', 'problems_capability.go'),
    'utf8',
  );
  const m = /CapabilityUnavailableType\s*=\s*"([^"]+)"/.exec(src);
  if (!m) throw new Error('P3-1281: CapabilityUnavailableType not found in problems_capability.go');
  return m[1];
}

/** A response in the shape `httputil.WriteProblem` writes. */
function problemJson(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ status, ...body }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

/** A response in the shape `httputil.WriteError` writes. */
function errorJson(status: number, message: string): Response {
  return new Response(
    JSON.stringify({ error: { message, type: 'invalid_request_error', code: status } }),
    { status, headers: { 'content-type': 'application/json; charset=utf-8' } },
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useToastStore.getState().clearAll();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useToastStore.getState().clearAll();
});

async function expectRejection(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toThrow();
}

describe('P3-1281 — the toast rule is keyed on the answer, not on the caller', () => {
  it('does not toast the capability refusal, with NO option passed', async () => {
    fetchMock.mockResolvedValue(
      problemJson(501, {
        type: capabilityUrnFromGo(),
        title: 'Image generation Is Not Set Up',
        detail:
          'Image generation is not set up on this machine, so RigRun did not start it. ' +
          'The request reached the right address; there is nothing behind it here.',
      }),
    );

    await expectRejection(apiFetch('/imagegen/providers', { method: 'GET' }));

    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('still toasts a real 5xx, so the removal did not delete the rule', async () => {
    fetchMock.mockResolvedValue(errorJson(500, 'the database is on fire'));

    await expectRejection(apiFetch('/anything', { method: 'POST', body: '{}' }));

    const said = useToastStore.getState().toasts.map((t) => t.message).join(' ');
    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(said).toContain('the database is on fire');
  });

  it('still toasts an UNTYPED 501, which has nowhere else to appear', async () => {
    // server.go:8601 — `s.writeError(w, http.StatusNotImplemented, "Backend
    // does not support model pulling")`. Same status, no problem type, and the
    // user pressed a button that now has no other answer.
    fetchMock.mockResolvedValue(errorJson(501, 'Backend does not support model pulling'));

    await expectRejection(apiFetch('/anything', { method: 'POST', body: '{}' }));

    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it('the option is gone from the whole renderer, not just from its one caller', () => {
    const files = [
      join(REPO_ROOT, 'rigrun-desktop', 'apps', 'desktop', 'src', 'lib', 'api.ts'),
      join(REPO_ROOT, 'rigrun-desktop', 'apps', 'desktop', 'src', 'stores', 'imagegenStore.ts'),
    ];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      // The name survives in prose explaining the removal; what must not
      // survive is a declaration or a call site.
      expect(src).not.toMatch(/suppressErrorToast\s*[?:,)]/);
      expect(src).not.toMatch(/suppressErrorToast\s*:\s*(true|false)/);
    }
  });
});
