// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
}));

// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: mockApiFetch,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

import { useFeedbackStore } from '../feedbackStore';

describe('feedbackStore — Zustand store for message feedback', () => {
  beforeEach(() => {
    useFeedbackStore.getState().reset();
    mockApiFetch.mockReset();
    mockApiFetch.mockResolvedValue(undefined);
  });

  describe('initial state', () => {
    it('should start with empty ratings', () => {
      const state = useFeedbackStore.getState();
      expect(state.ratings).toEqual({});
    });
  });

  describe('submitFeedback', () => {
    it('should store a positive rating for a message', () => {
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'positive');

      expect(useFeedbackStore.getState().ratings['msg-1']).toBe('positive');
    });

    it('should toggle off when same rating is submitted again', () => {
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'positive');
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'positive');

      expect(useFeedbackStore.getState().ratings['msg-1']).toBeUndefined();
    });

    it('should switch rating from positive to negative', () => {
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'positive');
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'negative');

      expect(useFeedbackStore.getState().ratings['msg-1']).toBe('negative');
    });

    it('should call apiFetch to sync with backend', () => {
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'positive');

      expect(mockApiFetch).toHaveBeenCalledWith(
        '/conversations/conv-1/messages/msg-1/feedback',
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });
  });

  describe('clearFeedback', () => {
    it('should remove feedback for a specific message', () => {
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'positive');
      useFeedbackStore.getState().clearFeedback('msg-1');

      expect(useFeedbackStore.getState().ratings['msg-1']).toBeUndefined();
    });
  });

  describe('getRating', () => {
    it('should return the rating for a message', () => {
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'negative');

      expect(useFeedbackStore.getState().getRating('msg-1')).toBe('negative');
    });

    it('should return null for a message with no rating', () => {
      expect(useFeedbackStore.getState().getRating('nonexistent')).toBeNull();
    });
  });

  describe('reset', () => {
    it('should clear all ratings', () => {
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-1', 'positive');
      useFeedbackStore.getState().submitFeedback('conv-1', 'msg-2', 'negative');

      useFeedbackStore.getState().reset();

      expect(useFeedbackStore.getState().ratings).toEqual({});
    });
  });
});
