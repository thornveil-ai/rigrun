// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useRef, useCallback } from 'react';

// ---------------------------------------------------------------------------
// WaveformVisualizer
//
// Displays a small horizontal bar of 50 vertical bars that react to the
// microphone audio level during recording. Uses the Web Audio API
// AnalyserNode to sample frequency data in real time.
// ---------------------------------------------------------------------------

interface WaveformVisualizerProps {
  isActive: boolean;
  /** Optional external MediaStream to reuse (avoids opening a second mic). */
  stream?: MediaStream;
  className?: string;
}

const BAR_COUNT = 50;
const BAR_WIDTH = 2.5;
const BAR_GAP = 1.5;
const BAR_MIN_HEIGHT = 2;
const BAR_MAX_HEIGHT = 24;
const CANVAS_WIDTH = BAR_COUNT * (BAR_WIDTH + BAR_GAP);
const CANVAS_HEIGHT = BAR_MAX_HEIGHT + 4; // small padding
/** Resolve CSS custom property for canvas fillStyle (canvas API doesn't support var()). */
function getAccentColor(el: HTMLElement | null): string {
  if (!el) return 'var(--c-accent)';
  return getComputedStyle(el).getPropertyValue('--c-accent').trim() || 'var(--c-accent)';
}

export const WaveformVisualizer = React.memo(function WaveformVisualizer({
  isActive,
  stream: externalStream,
  className,
}: WaveformVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animFrameRef = useRef<number>(0);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const accentColorRef = useRef<string>('var(--c-accent)');

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const analyser = analyserRef.current;
    if (!canvas || !analyser) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(dataArray);

    ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    // Sample frequency bins evenly across the bar count
    const step = Math.max(1, Math.floor(dataArray.length / BAR_COUNT));
    // Cache accent color once per frame instead of per-bar (avoids 50x getComputedStyle)
    const fillColor = accentColorRef.current;

    for (let i = 0; i < BAR_COUNT; i++) {
      const idx = i * step;
      const value = (idx < dataArray.length ? dataArray[idx] : 0) / 255; // normalize 0-1
      const barHeight =
        BAR_MIN_HEIGHT + value * (BAR_MAX_HEIGHT - BAR_MIN_HEIGHT);
      const x = i * (BAR_WIDTH + BAR_GAP);
      const y = (CANVAS_HEIGHT - barHeight) / 2;

      ctx.fillStyle = fillColor;
      ctx.beginPath();
      // Rounded rectangle (rounded caps)
      const radius = BAR_WIDTH / 2;
      ctx.roundRect(x, y, BAR_WIDTH, barHeight, radius);
      ctx.fill();
    }

    animFrameRef.current = requestAnimationFrame(draw);
  }, []);

  useEffect(() => {
    if (!isActive) {
      // Cleanup when deactivated
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = 0;
      }
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
      if (streamRef.current) {
        // Only stop tracks if we opened the stream ourselves
        if (!externalStream) {
          streamRef.current.getTracks().forEach((t) => t.stop());
        }
        streamRef.current = null;
      }
      analyserRef.current = null;

      // Clear canvas
      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx?.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
      }
      return;
    }

    // Start audio analysis
    let cancelled = false;

    async function startAnalyser() {
      try {
        // BUG FIX: Reuse external stream if provided to avoid opening
        // a duplicate microphone stream alongside VoiceInputButton.
        const stream = externalStream ?? await navigator.mediaDevices.getUserMedia({
          audio: true,
        });
        if (cancelled) {
          // Only stop tracks if we opened the stream ourselves
          if (!externalStream) {
            stream.getTracks().forEach((t) => t.stop());
          }
          return;
        }

        streamRef.current = stream;
        const audioCtx = new AudioContext();
        audioCtxRef.current = audioCtx;

        const source = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.7;
        source.connect(analyser);
        analyserRef.current = analyser;

        // Cache accent color once at start (avoid per-frame getComputedStyle)
        accentColorRef.current = getAccentColor(canvasRef.current);
        // Start render loop
        animFrameRef.current = requestAnimationFrame(draw);
      } catch {
        // Microphone access denied or not available - fail silently
      }
    }

    startAnalyser();

    return () => {
      cancelled = true;
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = 0;
      }
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
      if (streamRef.current) {
        // Only stop tracks if we opened the stream ourselves
        if (!externalStream) {
          streamRef.current.getTracks().forEach((t) => t.stop());
        }
        streamRef.current = null;
      }
      analyserRef.current = null;
    };
  }, [isActive, externalStream, draw]);

  if (!isActive) return null;

  return (
    <canvas
      ref={canvasRef}
      width={CANVAS_WIDTH}
      height={CANVAS_HEIGHT}
      className={className}
      style={{ display: 'block' }}
      aria-hidden="true"
      data-testid="waveform-visualizer"
    />
  );
});
