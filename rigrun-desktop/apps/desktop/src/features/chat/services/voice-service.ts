// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// voice-service
//
// Audio recording via MediaRecorder API and transcription via server-side
// Whisper endpoint. Provides a VoiceRecorder factory, transcription helper,
// and a Whisper availability check.
// ---------------------------------------------------------------------------

import { apiFetch } from '@/lib/api';
import i18n from '@/lib/i18n';
import type { components } from '@rigrun/shared';

/**
 * The health payload, as go-server/openapi.yaml describes it and
 * openapi-typescript generates it. Not a hand-written interface: see
 * checkWhisperAvailable for why that distinction is the whole point of P3-16.
 */
type HealthResponse = components['schemas']['HealthResponse'];

/**
 * The one value of `whisper.status` that means the backend will transcribe.
 * Typed off the generated union, so a server-side enum change is a compile
 * error here rather than a comparison that is simply never true again.
 */
const WHISPER_ENABLED: NonNullable<HealthResponse['whisper']>['status'] = 'enabled';

const MAX_DURATION_SECS = 120;
const MIN_DURATION_SECS = 0.5;
const DATA_INTERVAL_MS = 250;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TranscriptionResult {
  text: string;
  language: string;
  duration_secs: number;
}

export interface VoiceRecorder {
  start(): Promise<void>;
  stop(): Promise<Blob>;
  cancel(): void;
  isRecording: boolean;
  duration: number; // seconds
}

// ---------------------------------------------------------------------------
// createVoiceRecorder
// ---------------------------------------------------------------------------

export interface VoiceRecorderOptions {
  /**
   * Called when the recording reaches MAX_DURATION_SECS.
   *
   * THE ONE AUTO-STOP (P3-76, blocker 4 of the four ADR 0002's CORRECTION
   * names). There used to be TWO timers counting to 120 seconds: this
   * service's `setInterval`, created inside `start()`, and a `setTimeout` in
   * voice-input-button.tsx scheduled immediately after `start()` resolved.
   * They raced, and the interval usually won because it was scheduled first.
   *
   * When it won, it called `mediaRecorder.stop()` DIRECTLY -- with
   * `resolveStop` and `rejectStop` still null, because nobody had called
   * `stop()`. `onstop` then resolved nothing and rejected nothing, `cleanup()`
   * dropped the chunks, and a full two-minute recording produced no
   * transcription, no text and no error. The button, meanwhile, saw
   * `isRecording === false` on its own timeout and returned to idle without a
   * word.
   *
   * There is now exactly one timer, it lives here, and reaching the cap calls
   * this instead of stopping the recorder behind its owner's back -- so the
   * stop goes through the same promise path a user's click does.
   */
  onMaxDuration?: () => void;
}

export function createVoiceRecorder(options: VoiceRecorderOptions = {}): VoiceRecorder {
  let mediaRecorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let chunks: Blob[] = [];
  let durationTimer: ReturnType<typeof setInterval> | null = null;
  let currentDuration = 0;
  let recording = false;
  let resolveStop: ((blob: Blob) => void) | null = null;
  let rejectStop: ((err: Error) => void) | null = null;
  let abandonedReason: string | null = null;

  function cleanup() {
    if (durationTimer) {
      clearInterval(durationTimer);
      durationTimer = null;
    }
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    mediaRecorder = null;
    recording = false;
    // CHAT-C03 FIX: Clear chunks array to release audio data from memory.
    // CUI audio must not linger after recording/transcription completes.
    chunks = [];
  }

  const recorder: VoiceRecorder = {
    get isRecording() {
      return recording;
    },

    get duration() {
      return currentDuration;
    },

    async start() {
      if (recording) return;

      chunks = [];
      currentDuration = 0;

      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });

      const mimeType = 'audio/webm;codecs=opus';
      mediaRecorder = new MediaRecorder(stream, {
        mimeType: MediaRecorder.isTypeSupported(mimeType)
          ? mimeType
          : undefined,
      });

      mediaRecorder.ondataavailable = (e: BlobEvent) => {
        if (e.data.size > 0) {
          chunks.push(e.data);
        }
      };

      mediaRecorder.onstop = () => {
        const blob = new Blob(chunks, { type: 'audio/webm;codecs=opus' });
        const resolve = resolveStop;
        const reject = rejectStop;
        const duration = currentDuration;
        resolveStop = null;
        rejectStop = null;
        cleanup();

        if (duration < MIN_DURATION_SECS) {
          reject?.(new Error('Recording too short'));
          return;
        }

        if (!resolve) {
          // Nobody was waiting for this blob. That is the P3-76 failure mode
          // and it is no longer possible through the auto-stop path -- but a
          // recorder can also be stopped by the browser (device unplugged,
          // track ended), and an audio recording that goes nowhere must not do
          // so quietly. Remember why, so the next stop() says it instead of
          // rejecting with the useless "Not recording".
          // Do not overwrite a more specific reason. The duration timer sets
          // one BEFORE it stops the recorder, and that one names the cap;
          // this generic sentence is for the cases nothing anticipated (the
          // device was unplugged, the track ended).
          abandonedReason ??= i18n.t('chat:voice.stoppedOnItsOwn');
          return;
        }
        resolve(blob);
      };

      mediaRecorder.start(DATA_INTERVAL_MS);
      recording = true;

      durationTimer = setInterval(() => {
        currentDuration += 1;
        if (currentDuration < MAX_DURATION_SECS) return;

        // THE ONLY auto-stop in the feature. See VoiceRecorderOptions above
        // for the two-timer race this replaces.
        //
        // Hand the stop back to whoever owns this recorder so it goes through
        // stop() and its promise. Stopping the MediaRecorder from in here is
        // precisely the bug: it discards the audio of the longest recordings
        // a user can make.
        if (durationTimer) {
          clearInterval(durationTimer);
          durationTimer = null;
        }
        if (options.onMaxDuration) {
          options.onMaxDuration();
          return;
        }

        // No owner asked to be told. Stop anyway -- a cap that can be ignored
        // by forgetting a callback is not a cap, and this one exists to bound
        // how much audio is held in memory -- but record WHY, so the audio
        // going nowhere is reported rather than silently dropped.
        abandonedReason = i18n.t('chat:voice.stoppedAtLimit', { seconds: MAX_DURATION_SECS });
        if (mediaRecorder && mediaRecorder.state === 'recording') {
          mediaRecorder.stop();
        }
      }, 1000);
    },

    stop(): Promise<Blob> {
      return new Promise<Blob>((resolve, reject) => {
        if (abandonedReason) {
          const reason = abandonedReason;
          abandonedReason = null;
          reject(new Error(reason));
          return;
        }
        if (!mediaRecorder || !recording) {
          reject(new Error('Not recording'));
          return;
        }
        resolveStop = resolve;
        rejectStop = reject;
        mediaRecorder.stop();
      });
    },

    cancel() {
      abandonedReason = null;
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        // Discard callbacks so no blob is returned
        resolveStop = null;
        rejectStop = null;
        mediaRecorder.stop();
      }
      cleanup();
      chunks = [];
      currentDuration = 0;
    },
  };

  return recorder;
}

// ---------------------------------------------------------------------------
// transcribeAudio
// ---------------------------------------------------------------------------

/**
 * The sample rate whisper.cpp works in. Everything it ships is trained at
 * 16 kHz and its WAV reader will not resample for you.
 */
export const WHISPER_SAMPLE_RATE = 16000;

/**
 * Encode mono float samples as a canonical 16-bit PCM RIFF/WAVE file.
 *
 * FINISH.md P3-76, blocker 3 of the four ADR 0002's CORRECTION names: "the
 * client records `audio/webm;codecs=opus` and nothing transcodes it". Nothing
 * did -- not in the renderer, not in the Electron main process, and not in
 * `handleTranscribeAudio`, which passed the upload straight to the binary. The
 * day whisper was wired, the engine would have been handed a Matroska
 * container it cannot open, and the user would have seen "Transcription
 * failed" with the real reason only in a subprocess's stderr.
 *
 * WHY THE TRANSCODE IS HERE AND NOT ON THE SERVER. The obvious server-side fix
 * is to shell out to ffmpeg, and it is the wrong one: it makes voice depend on
 * a binary RigRun does not ship and cannot assume, on a machine where the user
 * has no way to add one without being sent somewhere (P0-194). The renderer is
 * Chromium and already contains an Opus decoder and a resampler, so the
 * conversion costs a dependency of zero.
 *
 * A SECOND DEFECT CLOSES WITH IT. `transcribeLocal` estimated duration as
 * `fileSize / (16000 * 2)` -- a raw-PCM formula, applied to compressed Opus,
 * producing a figure about an order of magnitude too small and reporting it as
 * fact. Sending real 16 kHz PCM makes that arithmetic true, and the server now
 * reads the WAV header rather than assuming it.
 *
 * Exported because it is the part worth testing byte for byte: a header field
 * in the wrong place is invisible until an engine refuses the file.
 */
export function encodeWavPcm16Mono(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const bytesPerSample = 2;
  const dataBytes = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true); // file size minus the first 8 bytes
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk length
  view.setUint16(20, 1, true); // format 1 = PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true); // byte rate (mono)
  view.setUint16(32, bytesPerSample, true); // block align
  view.setUint16(34, 8 * bytesPerSample, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1, offset += 2) {
    // Clamp before scaling: a sample above 1.0 would wrap to a large negative
    // int16 and arrive as a click loud enough to matter to a speech model.
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }

  return buffer;
}

/**
 * Decode a recorded blob and resample it to mono 16 kHz.
 *
 * Kept separate from the encoder so the encoder can be tested without a Web
 * Audio implementation, and so a decode failure is distinguishable from an
 * encode failure in the message the user sees.
 */
export async function decodeToMono16k(blob: Blob): Promise<Float32Array> {
  const AudioContextCtor =
    typeof window !== 'undefined'
      ? (window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;

  if (!AudioContextCtor || typeof OfflineAudioContext === 'undefined') {
    throw new Error(i18n.t('chat:voice.cannotConvert'));
  }

  const bytes = await blob.arrayBuffer();
  const decodeContext = new AudioContextCtor();
  let decoded: AudioBuffer;
  try {
    decoded = await decodeContext.decodeAudioData(bytes);
  } catch {
    throw new Error(i18n.t('chat:voice.unreadableRecording'));
  } finally {
    void decodeContext.close();
  }

  const frames = Math.max(1, Math.ceil(decoded.duration * WHISPER_SAMPLE_RATE));
  const offline = new OfflineAudioContext(1, frames, WHISPER_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

/** Convert a recorded blob into the WAV file the transcription backend reads. */
export async function toWavPcm16Mono(blob: Blob): Promise<Blob> {
  const samples = await decodeToMono16k(blob);
  return new Blob([encodeWavPcm16Mono(samples, WHISPER_SAMPLE_RATE)], { type: 'audio/wav' });
}

export async function transcribeAudio(
  blob: Blob,
  language?: string,
): Promise<TranscriptionResult> {
  // Convert BEFORE upload. The server refuses a non-RIFF upload by name
  // (requireWavContainer in audio_handlers.go), so a regression here surfaces
  // as "the recording was not converted before it was sent" rather than as a
  // whisper.cpp stderr dump.
  const wav = await toWavPcm16Mono(blob);

  const formData = new FormData();
  formData.append('audio', wav, 'recording.wav');
  if (language) {
    formData.append('language', language);
  }

  return apiFetch<TranscriptionResult>('/audio/transcribe', {
    method: 'POST',
    body: formData,
    skipContentType: true, // Let browser set multipart boundary
  });
}

// ---------------------------------------------------------------------------
// checkWhisperAvailable
// ---------------------------------------------------------------------------

/**
 * Whether the backend can transcribe.
 *
 * THE DEFECT THIS ENCODES AGAINST (P3-16)
 * ---------------------------------------
 * This read `data.whisper.enabled` for as long as it existed. The server has
 * only ever sent `whisper.status: "enabled"` -- see `WhisperHealth` in
 * go-server/internal/server/server.go -- so the comparison was `undefined ===
 * true` against every backend ever built. `voiceAvailable` was permanently
 * false and rich-input-container.tsx rendered `{voiceAvailable &&
 * <VoiceInputButton/>}` as nothing. Button, recorder, waveform and the whole
 * transcription round trip were dead behind a one-word disagreement that
 * nothing in the build could see.
 *
 * The one-line repair was to read the right field. That is not the fix, because
 * it leaves the next rename exactly as silent as this one was. The fix is that
 * the shape is no longer described here at all: `HealthResponse` below comes
 * from packages/shared/src/generated/api-types.ts, which openapi-typescript
 * generates from go-server/openapi.yaml, which TestHealthSchemaMatchesTheHandler
 * pins to the Go struct by reflection. Rename the field at either end now and a
 * gate fails -- `npm run check` on this side, `go test ./internal/server` on the
 * other -- instead of the microphone quietly never appearing again.
 *
 * The legacy `enabled` boolean is NOT also accepted. Reading two field names is
 * how a contract stops being one: the wrong shape keeps working, so nothing
 * ever reports that it is wrong.
 *
 * WHY A FAILED CHECK THROWS RATHER THAN RETURNING false
 * -----------------------------------------------------
 * An absent `whisper` key is a determinate NO -- the handler holds it as a
 * pointer with omitempty and only writes it when transcription is configured.
 * A health request that FAILED is not a no; it is an unknown, and answering an
 * unknown with `false` is what made the original bug survive so long: a
 * permanently-off feature and an unreachable backend produced the same silent
 * result. Callers get the error and are expected to show it.
 */
export interface WhisperAvailability {
  /** The backend answered, and it can transcribe. */
  available: boolean;
  /**
   * Why it cannot, when it was ASKED to and cannot.
   *
   * P3-479. Before voice had a switch, "off" and "broken" could not be told
   * apart, because the only way to reach "off" was for nobody to have asked --
   * `WhisperConfig` was a struct field the shipped binary never assigned. Now
   * that an operator can switch it on, a third state exists: on, and unable to
   * run. The server reports that as `whisper.status: "disabled"` with a
   * `reason`, and it must NOT render the same as an unconfigured backend --
   * which renders as nothing at all. Null when the key is absent entirely,
   * which stays a determinate, silent no.
   */
  reason: string | null;
}

export async function checkWhisperAvailable(): Promise<WhisperAvailability> {
  const data = await apiFetch<HealthResponse>('/health');
  const whisper = data?.whisper;
  return {
    available: whisper?.status === WHISPER_ENABLED,
    reason: whisper?.reason?.trim() || null,
  };
}
