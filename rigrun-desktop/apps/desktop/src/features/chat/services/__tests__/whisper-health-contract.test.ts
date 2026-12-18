// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// FINISH.md P3-16 — the contract test the one-line fix was missing.
//
// THE DEFECT CLASS, NOT THE DEFECT
// --------------------------------
// voice-service.ts read `health.whisper.enabled`. The server sends
// `whisper.status: "enabled"` and never has sent an `enabled` boolean, so the
// comparison was `undefined === true` on every install that has ever existed.
// The microphone, the recorder, the waveform and the transcription round trip
// were all live code behind a permanently-false flag. Nothing failed. Nothing
// logged. The feature simply was not there.
//
// Repairing the field name does not repair that. What made it survive was that
// NO ARTEFACT IN THE BUILD KNEW THE TWO ENDS WERE SUPPOSED TO AGREE, so the
// next rename is free to do it again. Three artefacts now know:
//
//   1. go-server/internal/server/openapi_contract_test.go —
//      TestHealthSchemaMatchesTheHandler pins openapi.yaml's HealthResponse and
//      WhisperHealth to the Go structs by reflection. Rename a json tag, that
//      test fails.
//   2. packages/shared/src/__tests__/api-types-generated.test.ts — the
//      committed api-types.ts must regenerate byte-identically from
//      openapi.yaml. Change the spec without regenerating, that test fails.
//   3. THIS FILE — the client's read is exercised against the shape the server
//      actually serialises, and the type it reads through is the generated one,
//      so a field rename that survived (1) and (2) is a compile error here.
//
// The old e2e spec (feature-voice-availability) seeded BOTH `status: 'enabled'`
// and `enabled: true` in one body, which meant it passed whether the client
// read the right field or the wrong one. That is fixed there; this file is what
// makes the fix mean something.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { components } from '@rigrun/shared';

const apiFetchMock = vi.fn();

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
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrl: () => 'http://localhost:8787',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

const { checkWhisperAvailable } = await import('../voice-service');

type HealthResponse = components['schemas']['HealthResponse'];

/**
 * A verbatim GET /api/v1/health body from a backend with transcription on.
 *
 * Typed as the GENERATED HealthResponse rather than as a loose object literal
 * on purpose. If openapi.yaml ever stops describing the field the client reads,
 * this fixture stops compiling — which is the whole mechanism, and it is worth
 * more than the assertions below it.
 */
const WHISPER_ON: HealthResponse = {
  // 35A (P3-82) made the rolling-memory alias observable: only the server can
  // tell "I bound this port" from "something else is on it", so /health now
  // reports it and openapi.yaml marks it required. A fixture typed as the
  // generated HealthResponse therefore has to carry it -- which is this file's
  // own stated mechanism working, not a chore.
  // 39C (P0-174) made the chat-backend search asynchronous, so the server now
  // reports which of four states it is in rather than blocking startup until it
  // knows. `ready` is the case here: the configured backend answered its probe
  // and no search ran. openapi.yaml marks it required because the handler always
  // emits it -- so this fixture must carry it, which is the same mechanism the
  // header above describes, firing for the second time and working.
  chat_backend: { state: 'ready', elapsed_ms: 0 },
  // P2-2523: /health names the PROCESS it came from, so a client can tell a
  // restart from an aged-out token. Required on the generated type, which is
  // why this fixture carries it.
  process: { boot_id: 'bootid0000000000', started_at: '2026-09-22T14:02:11Z', uptime_seconds: 1 },
  rolling_alias: { port: '8096', bound: true },
  status: 'ok',
  version: '0.2.0',
  air_gapped: false,
  ollama_status: 'ok',
  cloud_status: 'not_configured',
  cache_enabled: true,
  cache_entries: 1,
  cache_hit_rate: 0.98,
  fips_mode: false,
  fips_available: false,
  // P3-22 added this to the contract; the fixture is typed as the generated
  // HealthResponse, so it must carry every required field the server sends.
  memory_status: 'ok',
  // A peer's P0-353 work made /health report the sandbox, and openapi.yaml
  // marks it required. A fixture typed as the generated HealthResponse
  // therefore has to carry it -- which is this file's own stated mechanism
  // working for the third time, not a chore.
  sandbox: {
    status: 'not_configured',
    isolated: false,
    measured_age_seconds: null,
    host_execution: 'unclassified',
  },
  whisper: { status: 'enabled', model: 'base.en', mode: 'local' },
};

/** The same backend with transcription off: the key is omitted entirely. */
const WHISPER_OFF: HealthResponse = { ...WHISPER_ON, whisper: undefined };

describe('P3-16: the whisper health contract', () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it('reads the field the server actually sends', async () => {
    apiFetchMock.mockResolvedValue(WHISPER_ON);

    await expect(checkWhisperAvailable()).resolves.toEqual({ available: true, reason: null });
    expect(apiFetchMock).toHaveBeenCalledWith('/health');
  });

  it('is not satisfied by the field the server has never sent', async () => {
    // The exact body the old client was written for, and that no backend has
    // ever produced. If this ever returns true again, someone has reintroduced
    // the `enabled` read — most likely as a "harmless" compatibility clause,
    // which is how a contract quietly stops being one.
    apiFetchMock.mockResolvedValue({ ...WHISPER_OFF, whisper: { enabled: true } });

    await expect(checkWhisperAvailable()).resolves.toEqual({ available: false, reason: null });
  });

  it('treats an omitted whisper key as a definite no', async () => {
    // Not a fallback: the handler's field is a pointer with omitempty, so its
    // absence is the server saying transcription is not configured.
    apiFetchMock.mockResolvedValue(WHISPER_OFF);

    await expect(checkWhisperAvailable()).resolves.toEqual({ available: false, reason: null });
  });

  it('treats an explicit disabled status as a definite no', async () => {
    apiFetchMock.mockResolvedValue({ ...WHISPER_ON, whisper: { status: 'disabled' } });

    await expect(checkWhisperAvailable()).resolves.toEqual({ available: false, reason: null });
  });

  // FINISH.md P3-479, and the state that did not exist when this file was
  // written. Voice had no switch at all -- `WhisperConfig` was a struct field
  // the shipped binary never assigned -- so the only way to reach "disabled"
  // was for nobody to have asked, and "off" and "broken" were the same fact.
  //
  // Now that an operator CAN switch it on, a third state exists: on, and
  // unable to run. The server reports it as `status: "disabled"` WITH a
  // reason, and the client must carry that reason through, because rendering
  // it identically to an unconfigured backend means rendering nothing -- and a
  // user who just enabled voice in Settings would see exactly what a user who
  // never touched it sees.
  it('carries the reason when the backend says voice is on and cannot run', async () => {
    apiFetchMock.mockResolvedValue({
      ...WHISPER_ON,
      whisper: {
        status: 'disabled',
        mode: 'local',
        // FINISH.md P3-1040: the server's actual wording. It opened "Voice
        // input is on, but ..." until that sentence was found under an OFF
        // switch -- one resolution serves both the live config and the
        // can-enable probe, so it may not state the switch. The fixture
        // tracks the writer; the assertion below is on the part that carries
        // the information either way.
        reason: 'Voice input needs a speech-to-text engine, and there is none on this machine yet.',
      },
    });

    const answer = await checkWhisperAvailable();
    expect(answer.available).toBe(false);
    // P3-1040: the assertion is that the SERVER'S sentence survives the
    // transport, so it matches the part that carries the information rather
    // than a leading clause. The clause it used to match ("no speech-to-text
    // engine") was the half that had to change: one resolution serves both
    // the live config and the can-enable probe, so it may not state the
    // switch, and "there is none on this machine yet" now carries the
    // negation that "no" used to.
    expect(answer.reason).toContain('speech-to-text engine');
    expect(answer.reason).toContain('none on this machine yet');
  });

  it('rejects rather than answering "no" when it could not ask', async () => {
    // A backend that did not answer is an unknown, and the original bug lived
    // for as long as it did because an unknown and a "no" were the same value.
    // The caller has to be able to tell them apart, so this throws.
    apiFetchMock.mockRejectedValue(new Error('Backend unreachable'));

    await expect(checkWhisperAvailable()).rejects.toThrow('Backend unreachable');
  });
});
