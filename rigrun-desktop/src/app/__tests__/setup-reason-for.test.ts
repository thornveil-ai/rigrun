// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect } from 'vitest';
import { setupReasonFor, type MeasuredReadiness } from '@/app/setup-status';

// FINISH.md P0-193 — the wizard's marker must say what was measured.
//
// `handleGetStarted` wrote `no-chat-model` whenever `caps.hasChat` was false,
// and `hasChat` is false in two states that call for opposite actions:
//
//   - GET /v1/models answered and listed nothing  -> nothing is installed
//   - GET /v1/models did not answer (401, timeout) -> nothing is KNOWN
//
// On a machine with three models on disk the second one wrote "No chat model
// is installed", which is the one instruction that cannot help: the user goes
// and installs a fourth. The banner in setup-incomplete-banner.tsx consults
// this marker whenever nothing is live-measurable, so a wrong marker is a
// wrong sentence on screen for as long as that condition holds.
//
// Each case below asserts the marker whose SENTENCE (setup.incomplete.* in
// locales/en/common.json) is true of the state described. Those sentences are
// quoted so a reader can check the mapping without opening the locale file.
//
// FINISH.md P0-1648 changed the first argument from `boolean` to
// `BackendReach`. The boolean collapsed "nothing answered" and "answered
// 200 with status: degraded" into one value, and the banner therefore told
// users "RigRun cannot reach its own server right now" about a server that
// had just answered. `true` became `'ok'` below -- every one of these cases
// is about a backend that answered healthily -- and the degraded state got a
// case of its own at the end.

const measured = (over: Partial<MeasuredReadiness> = {}): MeasuredReadiness => ({
  modelsAnswered: true,
  hasChat: true,
  ollamaModelCount: 0,
  testPassed: true,
  ...over,
});

describe('setupReasonFor', () => {
  it('reports the backend when /health did not answer', () => {
    // "RigRun cannot reach its own server right now."
    expect(setupReasonFor('unreachable', measured())).toBe('backend-unreachable');
  });

  it('reports the backend — NOT a missing model — when /v1/models did not answer', () => {
    // THE P0-193 CASE. Three models on disk, a 401 on the models call.
    // "No chat model is installed" would be a fabrication here.
    expect(
      setupReasonFor('ok', measured({ modelsAnswered: false, hasChat: false, ollamaModelCount: 3 })),
    ).toBe('backend-unreachable');
  });

  it('reports the backend when the models call did not answer and Ollama listed nothing either', () => {
    // Still nothing KNOWN about installation: the one call that could have
    // said so failed, and an empty Ollama list is also "could not ask".
    expect(
      setupReasonFor('ok', measured({ modelsAnswered: false, hasChat: false, ollamaModelCount: 0 })),
    ).toBe('backend-unreachable');
  });

  it('says models are installed but unserved when /v1/models answered empty and Ollama listed some', () => {
    // "Models are installed, but nothing is serving them."
    expect(
      setupReasonFor('ok', measured({ hasChat: false, ollamaModelCount: 2, testPassed: false })),
    ).toBe('model-not-responding');
  });

  it('says no chat model only when the models call answered and nothing is installed anywhere', () => {
    // "No chat model is installed." The single state that earns the claim.
    expect(
      setupReasonFor('ok', measured({ hasChat: false, ollamaModelCount: 0, testPassed: false })),
    ).toBe('no-chat-model');
  });

  it('says the model did not respond when one is listed and the ping failed', () => {
    expect(setupReasonFor('ok', measured({ hasChat: true, testPassed: false }))).toBe(
      'model-not-responding',
    );
  });

  it('treats a probe that produced nothing as unknown, not as a missing model', () => {
    // caps is null when testConnection threw before setCaps ran. The old code
    // fell through `caps?.hasChat !== true` into 'no-chat-model' here too.
    expect(setupReasonFor('ok', null)).toBe('backend-unreachable');
  });

  it("says no model server -- not 'unreachable' -- when /health answered degraded (P0-1648)", () => {
    // Measured against a real rigrun-server.exe with RIGRUN_BACKEND_URL on a
    // closed port: GET /health -> 200 OK,
    // {"status":"degraded","ollama_status":"unavailable", ...}.
    //
    // "No model server is answering, so sending a message will fail until one
    // is running." -- true. "RigRun cannot reach its own server right now."
    // -- which is what the boolean produced -- was not.
    expect(setupReasonFor('degraded', measured())).toBe('no-model-server');
  });

  it('prefers what the backend SAID about itself over what the model probe inferred', () => {
    // A degraded backend can still answer /v1/models with a stale list, and
    // the ping can still fail. The server's own statement is first-hand and
    // the probe's is an inference, so the inference must not overwrite it.
    expect(
      setupReasonFor('degraded', measured({ hasChat: false, ollamaModelCount: 0, testPassed: false })),
    ).toBe('no-model-server');
  });
});
