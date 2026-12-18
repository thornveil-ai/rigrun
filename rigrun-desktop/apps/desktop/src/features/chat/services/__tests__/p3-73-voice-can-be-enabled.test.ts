// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-73 / P3-479 — 52V, Wave 52.
//
// THIS FILE USED TO ASSERT THE OPPOSITE, AND THAT WAS CORRECT AT THE TIME.
//
// Wave 50 measured the row in full against a real backend: `/health` carried
// 12 keys and no `whisper`, there was no `[whisper]` section in
// config.example.toml, no `RIGRUN_WHISPER_*` anywhere in the tree, and the one
// shipped `ServerConfig` literal had 42 fields, none of them `WhisperConfig`.
// The product surface was HONEST -- the microphone rendered as nothing -- but
// honest by accident: an unassigned struct field, not a switch. So 50V pinned
// the accident into a posture with a test that failed the moment whisper
// acquired a knob, carrying the four blockers in its own failure message so
// that deleting it required reading them.
//
// This is that pin being cashed in, and its instructions followed to the
// letter. Its message said:
//
//   "If they are genuinely fixed, drive a real transcription round trip,
//    record it in _private_docs/FEATURE-ROUNDTRIP.md, and rewrite this test to
//    assert voice WORKS."
//
// ref-absent: _private_docs/FEATURE-ROUNDTRIP.md -- QUOTED, not cited. 66A: the
// line above reproduces 50V's instruction verbatim so that the instruction can
// be checked against what was done; it is not an offer of a document. The
// directory is gitignored (.gitignore:293) and stays that way, so nothing sends
// a reader there: the round trip's RESULT is the paragraph below and the named
// Go test, both of which a clone contains.
//
// All four are fixed, the round trip is driven (see
// go-server/internal/server/p3_73_voice_can_be_enabled_test.go and the run
// recorded in FEATURE-ROUNDTRIP.md), and this file now asserts the switch
// exists and that none of the four has been quietly undone.
//
// IT IS STILL A CROSS-MODULE SOURCE TEST (the P3-361 shape) rather than a
// behavioural one, and deliberately: each blocker lives in a different process
// -- the Electron main process, the renderer, the Go server -- and no single
// runtime harness sees all four. The behavioural tests exist alongside it and
// are named below, one per blocker. This file is what makes REMOVING one of
// them a failure rather than a silence.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** `.../apps/desktop/src/features/chat/services/__tests__` -> the repo root. */
const REPO_ROOT = join(__dirname, '..', '..', '..', '..', '..', '..', '..', '..');

const read = (rel: string) => readFileSync(join(REPO_ROOT, ...rel.split('/')), 'utf8');

/**
 * Read a file and fail LOUDLY if it is empty or missing, rather than letting
 * an assertion pass vacuously against nothing. Wave 37's lesson: a gate that
 * cannot perceive its subject must say so, not report a pass.
 */
function readNonEmpty(rel: string): string {
  const text = read(rel);
  expect(text.length, `${rel} is empty or unreadable — this test can no longer check what it claims to`).toBeGreaterThan(200);
  return text;
}

describe('P3-73: voice can be enabled, by a mechanism a person can reach', () => {
  it('the shipped binary assigns WhisperConfig — the wire that was missing', () => {
    const main = readNonEmpty('go-server/cmd/serve/main.go');

    // Guard the guard. If the literal is renamed or moved, this test would
    // otherwise pass or fail for the wrong reason.
    const start = main.indexOf('server.ServerConfig{');
    expect(
      start,
      'cmd/serve/main.go no longer contains a `server.ServerConfig{` literal — this test can no longer check what it claims to check',
    ).toBeGreaterThan(-1);

    const literal = main.slice(start, main.indexOf('\n\t}\n', start));
    expect(literal.length, 'failed to slice the ServerConfig literal').toBeGreaterThan(200);

    // COMMENTS STRIPPED FIRST, and this line exists because the falsification
    // run caught it: commenting the assignment out -- which is exactly how a
    // wire gets cut in practice -- left the word `WhisperConfig` inside the
    // slice, so a naive substring check passed against a binary that no longer
    // configures voice at all. An assertion a revert does not break is not an
    // assertion. The colon is required too, so the mention has to be an
    // assignment rather than prose.
    const code = literal
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');

    expect(
      code.includes('WhisperConfig:'),
      'the ServerConfig literal no longer assigns WhisperConfig. That is P3-73 exactly: the type, the handler, the health field and the client are all still there, and nothing wires them, so /health omits `whisper`, the microphone renders as nothing and POST /v1/audio/transcribe answers 503 on every install.',
    ).toBe(true);
  });

  it('the setting has a home in the config the CLI and the server share', () => {
    const cfg = readNonEmpty('go-server/internal/config/config.go');
    expect(cfg).toContain('Whisper WhisperConfig `toml:"whisper"');
    expect(cfg, 'the environment override is how an operator with no desktop app turns voice on').toContain(
      'RIGRUN_WHISPER_ENABLED',
    );

    const example = readNonEmpty('go-server/config.example.toml');
    expect(example).toContain('[whisper]');
  });

  it('the documented mechanism is an in-app control, not a text editor', () => {
    // THE JUDGEMENT CALL THIS ROW TURNS ON.
    //
    // A `[whisper]` section on its own would make voice switchable and leave
    // it undiscoverable, which is the defect the row started as, and it would
    // break the owner's standing rule directly (P0-194: RigRun does its own
    // setup and never sends a user to another application). The TOML section
    // is where the app WRITES; the panel is the way in.
    const panel = readNonEmpty('rigrun-desktop/apps/desktop/src/features/settings/voice-settings.tsx');
    expect(panel).toMatch(/apiFetch(?:<VoiceConfig>)?\('\/voice\/config'\)/);
    expect(panel, 'the panel must be able to TURN IT ON, not merely report on it').toContain("method: 'PUT'");

    // And it is mounted. A settings panel with no call site is the defect
    // class this repo has found repeatedly -- a fully built feature whose
    // halves were never joined.
    const tab = readNonEmpty('rigrun-desktop/apps/desktop/src/features/sidebar/settings-capabilities-tab.tsx');
    expect(tab).toContain('<VoiceSettings />');

    // The config example points AT the app rather than treating itself as the
    // destination.
    expect(read('go-server/config.example.toml')).toContain('Settings > Capabilities > Voice input');
  });

  it('blocker 1 is answered: the packaged app can reach the microphone', () => {
    // Behavioural test:
    // electron/main/__tests__/shell-security-controls.test.ts
    //   "grants the microphone to in-app content, audio only, and nothing else"
    const window = readNonEmpty('rigrun-desktop/electron/main/window.ts');
    expect(
      window.includes('permissionAllowsMicrophone'),
      'window.ts no longer grants the media permission. It returned callback(false) for EVERY permission except clipboard-sanitized-write, so getUserMedia was refused before any OS consent dialog and no amount of backend wiring reached past it.',
    ).toBe(true);
    // The grant must stay narrow, or "voice works" has silently become "the
    // webcam works".
    expect(window).toContain("mediaTypes.includes('video')");
    expect(window).toContain('isAllowedInAppNavigation(url)');
  });

  it('blocker 2 is answered: a voice error has somewhere to go', () => {
    // Behavioural test:
    // apps/desktop/src/features/chat/components/__tests__/voice-toast-channel.test.tsx
    const button = readNonEmpty(
      'rigrun-desktop/apps/desktop/src/features/chat/components/voice-input-button.tsx',
    );
    expect(button).toContain("import { useToastStore } from '@/stores/toastStore'");
    expect(
      button.includes("new CustomEvent('rigrun:toast'"),
      'voice is dispatching rigrun:toast again — an event with three dispatch sites in one file and zero listeners anywhere in the repo, while a working toast store is mounted and used by four other modules.',
    ).toBe(false);
  });

  it('blocker 3 is answered: the recording is converted to something the engine reads', () => {
    // Behavioural tests:
    //   apps/desktop/.../__tests__/p3-76-voice-blockers.test.ts (the encoder)
    //   go-server/internal/server/p3_73_voice_can_be_enabled_test.go (the refusal)
    const service = readNonEmpty(
      'rigrun-desktop/apps/desktop/src/features/chat/services/voice-service.ts',
    );
    expect(
      service.includes('toWavPcm16Mono'),
      'nothing converts the recording again. The client captures audio/webm;codecs=opus and whisper.cpp reads WAV.',
    ).toBe(true);
    expect(service).toContain("formData.append('audio', wav, 'recording.wav')");

    // The server half of the same contract: a non-RIFF upload is refused BY
    // NAME, so a transcode regression does not look like an engine failure.
    const handlers = readNonEmpty('go-server/internal/server/audio_handlers.go');
    expect(handlers).toContain('requireWavContainer');
  });

  it('blocker 4 is answered: there is one auto-stop and it keeps the audio', () => {
    // Behavioural test: p3-76-voice-blockers.test.ts, "hands the stop back to
    // its owner instead of stopping behind its back".
    const button = readNonEmpty(
      'rigrun-desktop/apps/desktop/src/features/chat/components/voice-input-button.tsx',
    );
    expect(
      button.includes('autoStopTimerRef.current = setTimeout'),
      'the second 120-second timer is back in the button. It raced the service interval, the interval usually won, and when it won it stopped the recorder with the promise resolvers still null — so a full two-minute recording produced no transcription and no error.',
    ).toBe(false);
    expect(button).toContain('onMaxDuration');
  });

  it('ADR 0002 carries the correction, and no longer asserts reachability unqualified', () => {
    const adr = readNonEmpty(
      'rigrun-desktop/docs/adr/0002-voice-policy-questions-against-shipped-impl.md',
    );

    expect(adr).toContain('CORRECTION (2026-09-13) — voice is unreachable BY ACCIDENT, not by design');
    expect(adr).toContain('THIS ENTIRE SECTION IS SUPERSEDED. Its finding is false.');

    // The falsified sentence is retained deliberately (this ADR's own
    // audit-trail principle), so it must carry its refutation beside it
    // rather than stand alone.
    const claim = 'Deployment operator must explicitly enable.';
    const at = adr.indexOf(claim);
    expect(at, 'the false claim was deleted rather than corrected — see the ADR on why retention beats deletion').toBeGreaterThan(-1);
    expect(adr.slice(at, at + claim.length + 120)).toContain('**FALSE.**');

    // And the correction is itself corrected: the four blockers it listed as
    // reasons NOT to wire voice are answered, and the ADR has to say so, or
    // the next reader finds a document warning them off work already done.
    expect(
      adr,
      'ADR 0002 still reads as though the four blockers were open. They are fixed; the ADR is the document a reviewer reads first.',
    ).toContain('RESOLUTION (2026-09-14)');
  });
});
