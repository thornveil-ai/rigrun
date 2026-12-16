// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  createVoiceRecorder,
  transcribeAudio,
  type VoiceRecorder,
} from '../services/voice-service';
import { WaveformVisualizer } from './waveform-visualizer';
import { useToastStore } from '@/stores/toastStore';
import i18n from '@/lib/i18n';

// ---------------------------------------------------------------------------
// VoiceInputButton
//
// Microphone button with three visual states: idle, recording, transcribing.
// During recording, shows a pulsing red ring, a stop icon, a duration badge,
// and a waveform visualizer. On stop, transcribes audio and calls back with
// the resulting text.
// ---------------------------------------------------------------------------

interface VoiceInputButtonProps {
  onTranscription: (text: string) => void;
  disabled?: boolean;
}

type VoiceState = 'idle' | 'recording' | 'transcribing';

export const VoiceInputButton = React.memo(function VoiceInputButton({
  onTranscription,
  disabled = false,
}: VoiceInputButtonProps) {
  const [state, setState] = useState<VoiceState>('idle');
  const [duration, setDuration] = useState(0);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const durationTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopRecordingRef = useRef<() => void>(() => {});

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      recorderRef.current?.cancel();
      if (durationTimerRef.current) {
        clearInterval(durationTimerRef.current);
      }
    };
  }, []);

  const startRecording = useCallback(async () => {
    try {
      // ONE auto-stop, and it belongs to the recorder (P3-76).
      //
      // What stood here was a second 120-second timer -- `autoStopTimerRef`, a
      // setTimeout scheduled right after start() resolved -- racing the
      // interval inside voice-service. The service's timer was created first
      // and usually won, and when it won it stopped the MediaRecorder directly
      // with no promise attached, so a full two-minute recording was discarded
      // with no transcription and no error. Reaching the cap now calls this,
      // which is the same path the user's click takes.
      const recorder = createVoiceRecorder({
        onMaxDuration: () => {
          void stopRecordingRef.current();
        },
      });
      recorderRef.current = recorder;
      await recorder.start();

      setState('recording');
      setDuration(0);

      durationTimerRef.current = setInterval(() => {
        setDuration((d) => d + 1);
      }, 1000);
    } catch (err) {
      // Permission denied or other error
      const message =
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'Microphone access denied'
          : 'Failed to start recording';
      showToast(message);
      setState('idle');
    }
  }, []);

  const stopRecording = useCallback(async () => {
    if (durationTimerRef.current) {
      clearInterval(durationTimerRef.current);
      durationTimerRef.current = null;
    }
    const recorder = recorderRef.current;
    if (!recorder || !recorder.isRecording) {
      setState('idle');
      return;
    }

    // CHAT-C03 FIX: Track blob for cleanup after transcription.
    // CUI audio data must not linger in memory after use.
    let audioBlob: Blob | null = null;

    try {
      audioBlob = await recorder.stop();
      setState('transcribing');

      const result = await transcribeAudio(audioBlob);
      if (result.text.trim()) {
        onTranscription(result.text.trim());
      }
      setState('idle');
      setDuration(0);
    } catch (err) {
      // EVERY failure says something now.
      //
      // P3-76(2): "too short" was deliberately silenced -- a sub-second tap on
      // the microphone produced no text and no explanation, which reads as the
      // feature being broken. It is a warning rather than an error because the
      // user did nothing wrong; they just let go too early.
      //
      // Everything else carries the real message where there is one. "Failed"
      // on its own was hiding the useful half: the recording could not be
      // converted, the engine is not configured, the model is missing.
      if (err instanceof Error && err.message === 'Recording too short') {
        showToast(i18n.t('chat:voice.tooShort'), 'warning');
      } else {
        const detail = err instanceof Error ? err.message.trim() : '';
        showToast(
          detail
            ? i18n.t('chat:voice.transcriptionFailedDetail', { detail })
            : i18n.t('chat:voice.transcriptionFailed'),
        );
      }
      setState('idle');
      setDuration(0);
    } finally {
      // CHAT-C03 FIX: Clear audio data from memory immediately after
      // transcription completes (success or failure) to prevent CUI
      // audio from lingering in the browser's memory.
      audioBlob = null;
      // Clear the recorder reference to release internal chunks
      recorderRef.current = null;
    }
  }, [onTranscription]);

  // Keep ref in sync so interval closure always calls latest version
  stopRecordingRef.current = stopRecording;

  const handleClick = useCallback(() => {
    if (state === 'idle') {
      startRecording();
    } else if (state === 'recording') {
      stopRecording();
    }
    // Do nothing if transcribing
  }, [state, startRecording, stopRecording]);

  const ariaLabel =
    state === 'idle'
      ? 'Start voice recording'
      : state === 'recording'
        ? `Stop recording (${duration}s)`
        : 'Transcribing audio...';

  return (
    <div className="relative flex items-center gap-2">
      {/* Waveform visualizer (appears during recording) */}
      <WaveformVisualizer isActive={state === 'recording'} />

      <button
        type="button"
        onClick={handleClick}
        disabled={disabled || state === 'transcribing'}
        aria-label={ariaLabel}
        data-testid="voice-input-button"
        className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-xl transition-colors focus-visible:outline-none focus-visible:ring-2"
        style={{
          backgroundColor:
            state === 'recording' ? 'color-mix(in srgb, var(--c-danger) 15%, transparent)' : 'var(--c-bg-surface)',
          color:
            state === 'recording'
              ? 'var(--c-danger)'
              : state === 'transcribing'
                ? 'var(--c-text-secondary)'
                : 'var(--c-text-secondary)',
          opacity: state === 'transcribing' ? 0.5 : 1,
          cursor:
            state === 'transcribing' || disabled
              ? 'not-allowed'
              : 'pointer',
        }}
        onMouseEnter={(e) => {
          if (state === 'idle' && !disabled) {
            e.currentTarget.style.color = 'var(--c-text-primary)';
            e.currentTarget.style.backgroundColor = 'var(--c-bg-hover)';
          }
        }}
        onMouseLeave={(e) => {
          if (state === 'idle') {
            e.currentTarget.style.color = 'var(--c-text-secondary)';
            e.currentTarget.style.backgroundColor = 'var(--c-bg-surface)';
          }
        }}
      >
        {/* Pulsing ring during recording */}
        {state === 'recording' && (
          <span
            className="absolute inset-0 rounded-xl"
            style={{
              border: '2px solid var(--c-danger)',
              animation: 'voice-pulse 1.5s ease-in-out infinite',
            }}
            aria-hidden="true"
          />
        )}

        {/* Icon */}
        {state === 'idle' && <MicIcon />}
        {state === 'recording' && <StopIcon />}
        {state === 'transcribing' && <SpinnerIcon />}

        {/* Duration badge (top-right corner during recording) */}
        {state === 'recording' && (
          <span
            className="absolute -right-1 -top-1 flex items-center justify-center rounded-full px-1.5 text-[10px] font-medium tabular-nums"
            style={{
              backgroundColor: 'var(--c-danger)',
              color: 'var(--c-text-primary)',
              minWidth: '20px',
              height: '18px',
              lineHeight: '18px',
            }}
            aria-live="polite"
            aria-atomic="true"
          >
            {duration}s
          </span>
        )}
      </button>

      <style>{voicePulseStyles}</style>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Icons (inline SVGs to avoid lucide dependency)
// ---------------------------------------------------------------------------

function MicIcon() {
  return (
    <svg
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      viewBox="0 0 24 24"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg
      className="h-5 w-5"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  );
}

function SpinnerIcon() {
  return (
    <svg
      className="h-5 w-5"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
      style={{ animation: 'spin 1s linear infinite' }}
    >
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Toast helper
// ---------------------------------------------------------------------------

/**
 * Show a voice error where a person can see it.
 *
 * FINISH.md P3-74 / P3-101, blocker 2 of the four ADR 0002's CORRECTION names.
 * This function used to dispatch a `rigrun:toast` CustomEvent, under a comment
 * hoping that "the rich-input-container or a global provider CAN subscribe" to
 * it. Nothing ever did. A repo-wide grep found three hits for that event name,
 * all of them in this one file, and zero listeners anywhere -- while
 * `toastStore` was mounted in `Toast.tsx` and used by four other modules.
 *
 * So "Microphone access denied", "Failed to start recording" and
 * "Transcription failed" were all dispatched into a channel with no other end.
 * P3-101 measured the consequence directly: with permission denied, `ANY page
 * text changed?: false` -- you click the microphone and not one pixel moves.
 *
 * The fix is the import above. There is no event, no provider to write, and no
 * second toast mechanism: the store four other modules already use is the one
 * this uses. Two notification systems is how one of them stops working without
 * anybody noticing, which is exactly what happened here.
 */
function showToast(message: string, type: 'error' | 'warning' = 'error') {
  useToastStore.getState().addToast(type, message);
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const voicePulseStyles = `
@keyframes voice-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.5; transform: scale(1.08); }
}
@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
`;
