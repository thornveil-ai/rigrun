// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useEffect, useRef, useState } from 'react';

// ---------------------------------------------------------------------------
// NotifyWhenDoneButton
//
// Long-stream affordance: when a streaming response has run for >10s, surface
// a small "Notify when done" pill. Clicking arms the flow, requests browser
// Notification permission, and on stream completion — if the tab is hidden —
// fires a content-free desktop notification.
//
// Federally-fit posture: notification body is the literal string
// "Your reply is ready." No conversation title, no preview, no model output.
// Conversation titles are model-generated and therefore content under the
// federal-fit honesty contracts (see artifact-marker-convention-v1.md and
// the Phase 4 notes in claude-ai-parity-implementation-plan-v3.1).
//
// Structure proposed by gemma-4-31b-abliterated; Claude Code patched timer
// semantics (setInterval → setTimeout + cleanup), SSR-safety on the
// Notification global, CSS var name, and the 'use client' directive.
// ---------------------------------------------------------------------------

interface NotifyWhenDoneButtonProps {
  isStreaming: boolean;
}

const WAIT_MS = 10_000;

function readToggleEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  return localStorage.getItem('rigrun:notifications:responseComplete') !== 'false';
}

function readPermission(): NotificationPermission {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'default';
  }
  return Notification.permission;
}

function soundEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  return localStorage.getItem('rigrun:notifications:sound') === 'true';
}

/**
 * Short programmatic chime via Web Audio — no data URI or external asset, so it
 * plays under the app's strict CSP. Backs the Notifications → Sound toggle,
 * which previously persisted a preference nothing ever played.
 */
function playCompletionChime(): void {
  try {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = 'sine';
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.28);
    osc.start();
    osc.stop(ctx.currentTime + 0.3);
    osc.onended = () => {
      void ctx.close();
    };
  } catch {
    // Audio unavailable — ignore.
  }
}

export function NotifyWhenDoneButton({ isStreaming }: NotifyWhenDoneButtonProps) {
  const [hasWaitedEnough, setHasWaitedEnough] = useState(false);
  const [isArmed, setIsArmed] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>('default');

  // Hydrate permission from the browser on mount (SSR-safe deferred read).
  useEffect(() => {
    setPermission(readPermission());
  }, []);

  // Timer: arms `hasWaitedEnough` after WAIT_MS of continuous streaming.
  // Cancels on un-stream or unmount. Single timeout (not interval) so we
  // don't re-fire every 10s.
  useEffect(() => {
    if (!isStreaming) {
      setHasWaitedEnough(false);
      return;
    }
    const id = setTimeout(() => setHasWaitedEnough(true), WAIT_MS);
    return () => clearTimeout(id);
  }, [isStreaming]);

  // Completion: when isStreaming flips false AND we were armed AND the tab
  // is hidden, fire the notification. Always reset armed state so a fresh
  // stream starts clean.
  const wasStreamingRef = useRef(isStreaming);
  useEffect(() => {
    const wasStreaming = wasStreamingRef.current;
    wasStreamingRef.current = isStreaming;
    if (wasStreaming && !isStreaming) {
      if (isArmed) {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          try {
            new Notification('RigRun', { body: 'Your reply is ready' });
          } catch {
            // Permission revoked between arming and firing, or browser refused.
            // Swallow — the user can re-arm next stream.
          }
        }
        // Chime on completion when the Sound toggle is on (regardless of
        // visibility — a sound is useful even if the tab is focused elsewhere).
        if (soundEnabled()) playCompletionChime();
      }
      setIsArmed(false);
    }
  }, [isStreaming, isArmed]);

  const handleClick = () => {
    if (typeof Notification === 'undefined') return;
    Notification.requestPermission().then((next) => {
      setPermission(next);
      if (next === 'granted') {
        setIsArmed(true);
      }
    });
  };

  const enabled = readToggleEnabled();
  const hide =
    !isStreaming ||
    !hasWaitedEnough ||
    !enabled ||
    permission === 'denied';

  if (hide) return null;

  return (
    <div className="flex justify-center py-1">
      <button
        type="button"
        onClick={handleClick}
        disabled={isArmed}
        aria-label={isArmed ? 'Notification armed; will fire when response finishes' : 'Notify me when this response finishes'}
        style={{
          backgroundColor: isArmed ? 'var(--c-bg-surface)' : 'transparent',
          color: isArmed ? 'var(--c-text-primary)' : '#a16207',
          border: `1px solid ${isArmed ? 'var(--c-border)' : '#a16207'}`,
          borderRadius: 999,
          padding: '4px 12px',
          fontSize: 12,
          fontWeight: 500,
          cursor: isArmed ? 'default' : 'pointer',
          transition: 'all 0.15s ease',
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
        }}
      >
        {isArmed ? (
          <>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
            Will notify
          </>
        ) : (
          'Notify when done'
        )}
      </button>
    </div>
  );
}
