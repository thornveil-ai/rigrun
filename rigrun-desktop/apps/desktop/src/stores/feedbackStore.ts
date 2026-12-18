// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch } from '@/lib/api';

// ---------------------------------------------------------------------------
// feedbackStore
//
// Stores user feedback (thumbs up/down) for assistant messages. Optimistic
// local state persisted to localStorage via Zustand persist middleware.
// Syncs to Go backend at POST /conversations/{id}/messages/{msgId}/feedback.
// Feedback is keyed by messageId.
// ---------------------------------------------------------------------------

type FeedbackRating = 'positive' | 'negative';

interface FeedbackStore {
  /** Map of messageId → rating. */
  ratings: Record<string, FeedbackRating>;

  /** Submit or toggle feedback for a message. Clicking the same rating clears it. */
  submitFeedback: (conversationId: string, messageId: string, rating: FeedbackRating) => void;

  /** Clear feedback for a specific message. */
  clearFeedback: (messageId: string) => void;

  /** Get current rating for a message. */
  getRating: (messageId: string) => FeedbackRating | null;

  /** Reset all feedback state (used on logout / store reset). */
  reset: () => void;
}

const initialState = { ratings: {} as Record<string, FeedbackRating> };

export const useFeedbackStore = create<FeedbackStore>()(
  persist(
    (set, get) => ({
      ...initialState,

      submitFeedback: (conversationId, messageId, rating) => {
        // FIX: Read current rating inside functional set() to avoid TOCTOU race.
        // Previously read via get() which could see stale state on rapid clicks.
        let newRating: FeedbackRating | undefined;
        set((state) => {
          const current = state.ratings[messageId];
          newRating = current === rating ? undefined : rating;
          if (newRating) {
            return { ratings: { ...state.ratings, [messageId]: newRating } };
          } else {
            const { [messageId]: _, ...rest } = state.ratings;
            return { ratings: rest };
          }
        });

        // Fire-and-forget API call — local state is the source of truth.
        apiFetch(`/conversations/${conversationId}/messages/${messageId}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ rating: newRating ?? null }),
        }).catch((_err: unknown) => {
          // Silently ignore network errors; feedback is optimistic-local.
        });
      },

      clearFeedback: (messageId) => {
        // FIX: Use functional set() to avoid TOCTOU race on rapid clears
        set((state) => {
          const { [messageId]: _, ...rest } = state.ratings;
          return { ratings: rest };
        });
      },

      getRating: (messageId) => {
        return get().ratings[messageId] ?? null;
      },

      reset: () => set(initialState),
    }),
    {
      name: 'rigrun:feedback',
      partialize: (state) => ({ ratings: state.ratings }),
    },
  ),
);

// Self-register for global store reset (logout, etc.)
registerStoreReset('feedback', () => useFeedbackStore.getState().reset());
