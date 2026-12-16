// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Orchestrator calls carry the conversation's classification, or no marking at
 * all (FINISH.md P3-164).
 *
 * 31B fixed the SERVER half first — the host-execution gate honours
 * X-Classification — and left the client half, so every build, plan and review
 * call arrived unmarked and the gate could not see a classification it was
 * never told.
 *
 * The second half of this file is the part that matters most and is easiest to
 * "fix" wrongly. 31B's warning, kept verbatim in the row:
 *
 *   do NOT add a `?? 'UNCLASSIFIED'` fallback there. Omitting the header and
 *   sending a fabricated marking are not the same thing, and the second is
 *   worse — it is P0-99's defect (FOUO stamped CONFIDENTIAL) reached by a
 *   different route.
 *
 * So the no-conversation case asserts the ABSENCE of the header, not the
 * presence of a benign-looking value. go-server's
 * TestBuildTestRouteProceedsUnmarked is the other end of that contract.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const apiFetchMock = vi.fn().mockResolvedValue({});
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    // P0-218: `...actual` means an export nobody names here is the LIVE one, and
    // apiFetchRaw is the other function in lib/api.ts that calls fetch(). Naming
    // it is what keeps the spread from trading a drift bug for a network bug.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
    getApiBaseLive: () => 'http://localhost:8080/v1',
  };
});

import {
  planGoal,
  startBuild,
  continueBuild,
  reviewBuild,
  testBuild,
  fetchStackStatus,
  listBuilds,
  cancelBuild,
  runGoal,
  streamBuild,
} from '../api';
import { useConversationStore } from '@/stores/conversationStore';

function setActiveClassification(classification: string | null): void {
  useConversationStore.setState({
    activeConversation: classification
      ? ({ id: 'conv-1', classification } as never)
      : null,
  });
}

/** Headers on the Nth apiFetch call, as the caller passed them. */
function headersOfCall(n = 0): Record<string, string> {
  const opts = apiFetchMock.mock.calls[n]?.[1] as { headers?: Record<string, string> } | undefined;
  return opts?.headers ?? {};
}

describe('orchestrator calls carry the conversation classification', () => {
  beforeEach(() => {
    apiFetchMock.mockClear();
    apiFetchMock.mockResolvedValue({ id: 'build-1', answer: '', roles: [], builds: [] });
    setActiveClassification(null);
  });

  afterEach(() => {
    setActiveClassification(null);
    vi.unstubAllGlobals();
  });

  it('startBuild sends the marking — this is the call 31B built the gate for', async () => {
    setActiveClassification('CUI');
    await startBuild({ goal: 'g', tasks: [] });
    expect(headersOfCall()['X-Classification']).toBe('CUI');
  });

  it.each([
    ['planGoal', () => planGoal('g')],
    ['continueBuild', () => continueBuild('b1')],
    ['reviewBuild', () => reviewBuild('b1', 'q')],
    ['testBuild', () => testBuild('b1')],
    ['fetchStackStatus', () => fetchStackStatus()],
    ['listBuilds', () => listBuilds()],
    ['cancelBuild', () => cancelBuild('b1')],
  ])('%s sends the marking too', async (_name, call) => {
    setActiveClassification('SECRET');
    await call();
    expect(headersOfCall()['X-Classification']).toBe('SECRET');
  });

  it('the SSE run stream carries it, since that is where host execution happens', async () => {
    setActiveClassification('CUI');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: { getReader: () => ({ read: async () => ({ done: true }), releaseLock: () => {} }) },
    });
    vi.stubGlobal('fetch', fetchMock);

    await runGoal('g', {});
    expect(fetchMock.mock.calls[0][1].headers['X-Classification']).toBe('CUI');
    // and it did not clobber the body's content type on the way
    expect(fetchMock.mock.calls[0][1].headers['Content-Type']).toBe('application/json');

    fetchMock.mockClear();
    await streamBuild('b1', {});
    expect(fetchMock.mock.calls[0][1].headers['X-Classification']).toBe('CUI');
  });

  it('a lowercase marking is passed through as stored, not invented', async () => {
    // conversationStore writes lowercase to the backend and does not normalize
    // on read; ParseClassification uppercases server-side.
    setActiveClassification('cui');
    await planGoal('g');
    expect(headersOfCall()['X-Classification']).toBe('cui');
  });

  // -------------------------------------------------------------------------
  // 31B's warning
  // -------------------------------------------------------------------------

  it('sends NO header when there is no conversation — not a fabricated UNCLASSIFIED', async () => {
    setActiveClassification(null);
    await startBuild({ goal: 'g', tasks: [] });

    const headers = headersOfCall();
    expect(Object.keys(headers)).not.toContain('X-Classification');
    // Stated separately because this is the specific wrong fix: a header that
    // says UNCLASSIFIED is the app making a claim nobody made.
    expect(headers['X-Classification']).toBeUndefined();
    expect(JSON.stringify(headers)).not.toContain('UNCLASSIFIED');
  });

  it('the run stream is unmarked too when nothing has been marked', async () => {
    setActiveClassification(null);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: { getReader: () => ({ read: async () => ({ done: true }), releaseLock: () => {} }) },
    });
    vi.stubGlobal('fetch', fetchMock);

    await runGoal('g', {});
    expect(fetchMock.mock.calls[0][1].headers['X-Classification']).toBeUndefined();
  });
});
