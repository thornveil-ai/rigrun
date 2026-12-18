// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-74 / P3-101 — 52V. Blocker 2 of the four ADR 0002's CORRECTION
// section names.
//
// `voice-input-button.tsx` dispatched a `rigrun:toast` CustomEvent for every
// voice error it could produce, under a comment hoping that "a toast provider
// CAN subscribe" to it. Nothing ever did: a repo-wide grep found three hits
// for that event name, all in that one file, and zero listeners anywhere --
// while `toastStore` was mounted in Toast.tsx and used by four other modules.
//
// P3-101 measured the consequence with the permission denied and with no
// device: `aria after click: "Start voice recording"`, `ANY page text changed?:
// false`. You click the microphone and not one pixel moves.
//
// WHAT THIS ASSERTS, and why it is two things rather than one. A test that
// only checked "a toast appears" would pass against a component that ALSO
// still dispatched the dead event, and the next person to read the file would
// find two notification mechanisms and keep the wrong one. So it asserts the
// message arrives in the store AND that nothing is dispatched into the void.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { useToastStore } from '@/stores/toastStore';

const getUserMedia = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => {
      throw new Error('P3-74: the network must not be reached by this test');
    }),
    // P0-228: under `...actual` an export nobody names is the REAL one, and
    // this one opens a socket. It throws rather than returning a benign value
    // so an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-228: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const { VoiceInputButton } = await import('../voice-input-button');

describe('P3-74: a voice error reaches a channel that has another end', () => {
  let dispatched: string[];
  let originalDispatch: typeof window.dispatchEvent;

  beforeEach(() => {
    useToastStore.getState().clearAll();
    dispatched = [];
    originalDispatch = window.dispatchEvent.bind(window);
    window.dispatchEvent = ((event: Event) => {
      dispatched.push(event.type);
      return originalDispatch(event);
    }) as typeof window.dispatchEvent;

    getUserMedia.mockReset();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  });

  afterEach(() => {
    window.dispatchEvent = originalDispatch;
    vi.unstubAllGlobals();
  });

  it('puts a denied microphone on screen instead of into a dead event', async () => {
    // The exact error Chromium raises when the Electron permission handler
    // refuses -- which it did unconditionally until blocker 1 was fixed, so
    // this is the error a user would have hit first.
    getUserMedia.mockRejectedValue(
      Object.assign(new DOMException('Permission denied', 'NotAllowedError')),
    );

    render(<VoiceInputButton onTranscription={() => {}} />);
    fireEvent.click(screen.getByTestId('voice-input-button'));

    await waitFor(() => {
      expect(
        useToastStore.getState().toasts.length,
        'the microphone was refused and nothing appeared on screen -- which is P3-101 measuring "ANY page text changed?: false"',
      ).toBeGreaterThan(0);
    });

    const toast = useToastStore.getState().toasts[0];
    expect(toast.type).toBe('error');
    expect(toast.message).toMatch(/microphone/i);

    // AND the dead channel is gone. Keeping it alongside the working one is
    // how a component ends up with two notification systems and one of them
    // silently stops working, which is this row.
    expect(
      dispatched.filter((t) => t === 'rigrun:toast'),
      'voice still dispatches rigrun:toast, an event with zero listeners in the repo',
    ).toEqual([]);
  });

  it('says so when the device is missing, rather than returning to idle in silence', async () => {
    getUserMedia.mockRejectedValue(
      Object.assign(new DOMException('Requested device not found', 'NotFoundError')),
    );

    render(<VoiceInputButton onTranscription={() => {}} />);
    fireEvent.click(screen.getByTestId('voice-input-button'));

    await waitFor(() => {
      expect(useToastStore.getState().toasts.length).toBeGreaterThan(0);
    });
    expect(dispatched.filter((t) => t === 'rigrun:toast')).toEqual([]);
  });
});
