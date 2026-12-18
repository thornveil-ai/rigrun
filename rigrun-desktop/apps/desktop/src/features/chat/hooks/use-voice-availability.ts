// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// useVoiceAvailability
//
// Asks the backend once per browser session whether it can transcribe, and
// reports the answer as one of THREE outcomes rather than two.
//
// P3-16. The two-outcome version returned `false` both when the backend said
// "no whisper" and when the question could not be asked at all, and that
// conflation is exactly what let the original defect live for the whole life
// of the feature: the client was reading a field name the server has never
// sent, so the answer was always "no", and "always no" is indistinguishable
// from "correctly off" once an error has been flattened into it. Nobody could
// tell the difference, so nobody looked.
//
// An absent `whisper` key IS a determinate no — the server omits it when
// transcription is not configured — so `available: false` still means
// something definite. A failed request is not that. It sets `error`, and the
// composer renders a disabled control that says so instead of silently
// dropping the microphone.
// ---------------------------------------------------------------------------

import { useEffect, useState } from 'react';
import { checkWhisperAvailable } from '../services/voice-service';

export interface VoiceAvailability {
  /** The backend answered, and it can transcribe. */
  available: boolean;
  /** The question is still in flight. */
  loading: boolean;
  /** The question could not be answered. Not the same as `available: false`. */
  error: string | null;
  /**
   * The backend answered "no" AND said why — voice is switched on and cannot
   * run. Distinct from `error` (we could not ask) and from a plain
   * `available: false` with no reason (nobody configured voice, which renders
   * as nothing). P3-479.
   */
  reason: string | null;
}

type CachedAvailability = { available: boolean; error: string | null; reason: string | null };

/**
 * Session cache. `null` means "not asked yet"; an error is cached too, so a
 * dead backend is not re-polled by every composer mount — the app already has
 * a global offline banner for the reachability story.
 */
let cached: CachedAvailability | null = null;

/**
 * Everything currently showing an answer.
 *
 * WHY A SUBSCRIPTION AND NOT JUST A CACHE. Voice is now something a user can
 * TURN ON, in Settings, while the composer that would render the microphone is
 * already mounted behind the dialog. A per-mount cache means they switch it on,
 * close Settings, and see no microphone until they restart the app — which
 * reads exactly like the feature still being broken, and would be the third
 * time in this feature's history that a working backend produced a silently
 * absent control. So the answer is broadcast.
 */
const subscribers = new Set<(next: CachedAvailability) => void>();

async function ask(): Promise<CachedAvailability> {
  try {
    const { available, reason } = await checkWhisperAvailable();
    return { available, error: null, reason };
  } catch (err: unknown) {
    // Deliberately NOT `available: false` with no error. See the header.
    return {
      available: false,
      error: err instanceof Error ? err.message : String(err),
      reason: null,
    };
  }
}

/**
 * Re-ask the backend and tell every mounted consumer.
 *
 * Called by the voice settings panel after a change lands, so the composer's
 * microphone appears or disappears at the moment the user made it happen.
 */
export async function refreshVoiceAvailability(): Promise<void> {
  const next = await ask();
  cached = next;
  for (const notify of subscribers) notify(next);
}

export function useVoiceAvailability(): VoiceAvailability {
  const [state, setState] = useState<VoiceAvailability>(() =>
    cached
      ? { ...cached, loading: false }
      : { available: false, error: null, reason: null, loading: true },
  );

  useEffect(() => {
    let cancelled = false;

    const notify = (next: CachedAvailability) => {
      if (!cancelled) setState({ ...next, loading: false });
    };
    subscribers.add(notify);

    if (cached) {
      notify(cached);
    } else {
      void ask().then((next) => {
        cached = next;
        notify(next);
      });
    }

    return () => {
      cancelled = true;
      subscribers.delete(notify);
    };
  }, []);

  return state;
}
