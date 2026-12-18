// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-74 / P3-76 — 52V
//
// Two of the four blockers ADR 0002's CORRECTION section names, driven rather
// than described:
//
//   3. "The client records audio/webm;codecs=opus and nothing transcodes it."
//   4. "A 120 s auto-stop races the service timer and discards the recording."
//
// Blocker 1 (the Electron media permission) is in
// electron/main/__tests__/shell-security-controls.test.ts, because that code
// runs in the main process. Blocker 2 (the toast channel with no listeners) is
// in voice-toast-channel.test.ts.
//
// These were all DEAD CODE while the microphone never rendered, which is
// exactly why they needed writing down: the day whisper was wired they went
// live together, with nothing in the build able to see any of them.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { encodeWavPcm16Mono, WHISPER_SAMPLE_RATE, createVoiceRecorder } from '../voice-service';

// ---------------------------------------------------------------------------
// BLOCKER 3 — the container
// ---------------------------------------------------------------------------

/** Read a little-endian unsigned integer of `bytes` width at `offset`. */
function le(view: DataView, offset: number, bytes: 2 | 4): number {
  return bytes === 2 ? view.getUint16(offset, true) : view.getUint32(offset, true);
}

function ascii(view: DataView, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}

describe('P3-76 blocker 3: the recording is converted to something whisper.cpp can read', () => {
  it('writes a canonical 16 kHz mono 16-bit RIFF/WAVE header', () => {
    // Half a second of a constant value, so the payload length is a number
    // this test can state rather than derive from the thing under test.
    const samples = new Float32Array(WHISPER_SAMPLE_RATE / 2).fill(0.5);
    const view = new DataView(encodeWavPcm16Mono(samples, WHISPER_SAMPLE_RATE));

    // THE FIELD THAT MATTERS MOST is the first four bytes. A WebM file starts
    // 1A 45 DF A3 and an Ogg file starts "OggS"; the server refuses both BY
    // NAME (requireWavContainer in audio_handlers.go). If this says anything
    // but RIFF, the transcode did not happen.
    expect(ascii(view, 0, 4)).toBe('RIFF');
    expect(ascii(view, 8, 4)).toBe('WAVE');
    expect(ascii(view, 12, 4)).toBe('fmt ');
    expect(ascii(view, 36, 4)).toBe('data');

    expect(le(view, 16, 4), 'PCM fmt chunk length').toBe(16);
    expect(le(view, 20, 2), 'format tag: 1 = uncompressed PCM').toBe(1);
    expect(le(view, 22, 2), 'channel count: whisper.cpp wants mono').toBe(1);
    expect(le(view, 24, 4), 'sample rate').toBe(16000);
    expect(le(view, 28, 4), 'byte rate = rate * channels * bytes-per-sample').toBe(32000);
    expect(le(view, 32, 2), 'block align').toBe(2);
    expect(le(view, 34, 2), 'bits per sample').toBe(16);

    // The two length fields, which are where a hand-written WAV header
    // normally goes wrong: an engine reads the data length and stops there.
    expect(le(view, 40, 4), 'data chunk length').toBe(samples.length * 2);
    expect(le(view, 4, 4), 'RIFF length = everything after the first 8 bytes').toBe(
      36 + samples.length * 2,
    );
    expect(view.byteLength).toBe(44 + samples.length * 2);
  });

  it('gives the server a duration it can compute, which is the second half of the same defect', () => {
    // transcribeLocal estimated duration as fileSize / (16000 * 2) -- a
    // raw-PCM formula applied to compressed Opus, roughly an order of
    // magnitude low, and reported to the client as fact. One second of what
    // this encoder produces has to BE one second by that arithmetic.
    const oneSecond = new Float32Array(WHISPER_SAMPLE_RATE);
    const bytes = encodeWavPcm16Mono(oneSecond, WHISPER_SAMPLE_RATE).byteLength;
    expect((bytes - 44) / (16000 * 2)).toBe(1);
  });

  it('clamps rather than wrapping, so a hot sample is not a click', () => {
    const view = new DataView(encodeWavPcm16Mono(new Float32Array([2, -2, 0]), WHISPER_SAMPLE_RATE));
    // Unclamped, 2 * 0x7fff wraps to a large NEGATIVE int16 -- an impulse
    // loud enough to matter to a speech model, from a sample that was merely
    // slightly too loud.
    expect(view.getInt16(44, true)).toBe(32767);
    expect(view.getInt16(46, true)).toBe(-32768);
    expect(view.getInt16(48, true)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// BLOCKER 4 — the auto-stop race
// ---------------------------------------------------------------------------

/**
 * The smallest MediaRecorder that can exhibit the defect: it emits one chunk,
 * and `stop()` fires `onstop` on the next tick.
 */
class FakeMediaRecorder {
  static isTypeSupported() {
    return true;
  }

  static instances: FakeMediaRecorder[] = [];

  state: 'inactive' | 'recording' = 'inactive';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor() {
    FakeMediaRecorder.instances.push(this);
  }

  start() {
    this.state = 'recording';
    this.ondataavailable?.({ data: new Blob(['audio'], { type: 'audio/webm' }) });
  }

  stop() {
    this.state = 'inactive';
    this.onstop?.();
  }
}

const fakeTrack = { stop: vi.fn() };

describe('P3-76 blocker 4: reaching the 120-second cap does not discard the recording', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeMediaRecorder.instances = [];
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [fakeTrack] })),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('hands the stop back to its owner instead of stopping behind its back', async () => {
    const onMaxDuration = vi.fn();
    const recorder = createVoiceRecorder({ onMaxDuration });

    await recorder.start();
    expect(recorder.isRecording).toBe(true);

    // 119 seconds: nothing yet.
    vi.advanceTimersByTime(119_000);
    expect(onMaxDuration).not.toHaveBeenCalled();
    expect(recorder.isRecording).toBe(true);

    // 120: the cap. THE ASSERTION THAT IS THE WHOLE ROW -- the recorder must
    // NOT have stopped itself. The old code called mediaRecorder.stop()
    // directly from this interval, with resolveStop and rejectStop still null
    // because nobody had called stop(); onstop then resolved nothing, cleanup
    // dropped the chunks, and a full two-minute recording produced no
    // transcription, no text and no error.
    vi.advanceTimersByTime(1_000);
    expect(onMaxDuration).toHaveBeenCalledTimes(1);
    expect(
      FakeMediaRecorder.instances[0].state,
      'the recorder stopped itself at the cap, which is how the audio was lost',
    ).toBe('recording');

    // And the owner's stop resolves with the audio, as a click would.
    const blob = await recorder.stop();
    expect(blob.size).toBeGreaterThan(0);
  });

  it('never lets a stopped recording go nowhere silently', async () => {
    // No onMaxDuration: the cap still applies -- it bounds how much audio is
    // held in memory -- but a cap that quietly threw away the recording is the
    // defect. The next stop() says what happened.
    const recorder = createVoiceRecorder();

    await recorder.start();
    vi.advanceTimersByTime(120_000);

    await expect(recorder.stop()).rejects.toThrow(/limit/i);
  });

  it('runs exactly one timer, so there is nothing left to race', async () => {
    // The two-timer arrangement is what made this a RACE rather than a plain
    // bug: whichever fired first won, and the loser found isRecording already
    // false. Counting the intervals is how a second one reappearing is caught
    // before it can start winning intermittently.
    const spy = vi.spyOn(globalThis, 'setInterval');
    const recorder = createVoiceRecorder({ onMaxDuration: vi.fn() });
    await recorder.start();
    expect(spy).toHaveBeenCalledTimes(1);
    recorder.cancel();
    spy.mockRestore();
  });
});
