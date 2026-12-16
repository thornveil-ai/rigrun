// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-1646 — "so this is not a missing-model problem", said to a user
// whose engine serves zero models.
//
// THE MEASUREMENT. Driven against a declared stub of the DEPENDENCY, answering
// `/api/tags -> {"models":[]}` — which is exactly a freshly-installed Ollama
// with nothing pulled. `classifyReadiness` returned `model-server-up` from
// `chatBackend.state` alone and `describeChatFailure` shipped:
//
//     "The model server at http://127.0.0.1:11434 (gemma4:e4b) is connected,
//      so this is not a missing-model problem. The request itself failed: ..."
//
// with `retryWillHelp: true` and `offers: []`. It rules out the one cause that
// IS present, tells the user to retry forever, gives them no control, and names
// a model that does not exist on that server.
//
// THE BRIEF SAYS `ModelReadiness` CARRIES NO MODEL COUNT. IT DOES.
// `installedModelCount` has been on the interface since P0-194 and is measured
// by `probeModelReadiness` whenever Ollama answers. So the defect is not a
// missing measurement — it is a branch that ignores every measurement the
// object is carrying and asserts a conclusion anyway. That is worse than the
// brief says, because the evidence to contradict the sentence was already in
// the argument.
//
// THIS FILE ASSERTS ON THE SENTENCE AND THE OFFERS, which is what a person
// meets. The file under test states the rule it was breaking: "Anything not
// measured is null, and a null makes the sentence say LESS."
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  describeChatFailure,
  classifyReadiness,
  NOTHING_MEASURED,
  type ModelReadiness,
} from '../model-readiness';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** apps/desktop/src/features/chat/__tests__ -> rigrun-desktop */
const ROOT = path.resolve(HERE, '..', '..', '..', '..', '..', '..');

/** The measured configuration: a server adopted, serving nothing. */
const ZERO_MODEL_SERVER: ModelReadiness = {
  ...NOTHING_MEASURED,
  backendAnswered: true,
  chatBackend: {
    state: 'adopted',
    baseUrl: 'http://127.0.0.1:11434',
    model: 'gemma4:e4b',
    elapsedMs: 120,
    detail: 'found on this machine',
  },
  ollamaInstalled: true,
  ollamaRunning: true,
  installedModelCount: 0,
};

/** The same server, serving models. The control. */
const STOCKED_SERVER: ModelReadiness = {
  ...ZERO_MODEL_SERVER,
  installedModelCount: 4,
};

/** Adopted, and nothing was measured about models either way. */
const UNMEASURED_SERVER: ModelReadiness = {
  ...NOTHING_MEASURED,
  backendAnswered: true,
  chatBackend: {
    state: 'adopted',
    baseUrl: 'http://192.168.1.40:8000',
    model: 'qwen3-30b',
    elapsedMs: 900,
    detail: 'saved build stack',
  },
};

describe('P0-1646 — a sentence may not rule out a cause it never measured', () => {
  it('still classifies an adopted server as model-server-up', () => {
    // The classification is not what is wrong. Guarding it so the fix cannot
    // be "reclassify it and hope".
    expect(classifyReadiness(ZERO_MODEL_SERVER)).toBe('model-server-up');
    expect(classifyReadiness(UNMEASURED_SERVER)).toBe('model-server-up');
  });

  it('does NOT say "not a missing-model problem" when the server serves zero models', () => {
    const out = describeChatFailure(ZERO_MODEL_SERVER, 'model "gemma4:e4b" not found');
    expect(
      out.text,
      'the sentence rules out the one cause that is present AND measured',
    ).not.toMatch(/not a missing-model problem/i);
  });

  it('says what IS true — the server serves no models', () => {
    const out = describeChatFailure(ZERO_MODEL_SERVER, 'model "gemma4:e4b" not found');
    expect(out.text).toMatch(/no models/i);
  });

  it('does not name a model that is not on that server', () => {
    const out = describeChatFailure(ZERO_MODEL_SERVER, 'model "gemma4:e4b" not found');
    // The model name may appear inside the server's own quoted error. It must
    // not appear as RigRun's own parenthetical claim that the server is
    // "connected (gemma4:e4b)".
    expect(out.text).not.toMatch(/is connected/i);
  });

  it('offers a control instead of an empty array', () => {
    const out = describeChatFailure(ZERO_MODEL_SERVER, 'model "gemma4:e4b" not found');
    expect(out.offers.length, 'told to retry forever with nothing to press').toBeGreaterThan(0);
    expect(out.offers).toContain('download-model');
  });

  it('does not promise that retrying will help when nothing will change', () => {
    const out = describeChatFailure(ZERO_MODEL_SERVER, 'model "gemma4:e4b" not found');
    expect(
      out.retryWillHelp,
      'a server with no models answers identically on every retry',
    ).toBe(false);
  });

  // The control, and it is the one that stops the fix from being "delete the
  // sentence". When the count WAS measured and is positive, ruling out a
  // missing model is a justified statement.
  it('DOES rule it out when the model count was measured and is positive', () => {
    const out = describeChatFailure(STOCKED_SERVER, 'connection reset');
    expect(out.text).toMatch(/not a missing-model problem/i);
    expect(out.retryWillHelp).toBe(true);
  });

  // The third state, which is the whole point of the file's own rule.
  it('says LESS, not more, when nothing was measured about models', () => {
    const out = describeChatFailure(UNMEASURED_SERVER, 'connection reset');
    expect(
      out.text,
      'nothing measured the model list on that server, so nothing may be ruled out',
    ).not.toMatch(/not a missing-model problem/i);
    // And it must not claim the opposite either.
    expect(out.text).not.toMatch(/no models/i);
    // It is still honest about what it DOES know.
    expect(out.text).toContain('connection reset');
  });

  it('never loses the underlying transport error', () => {
    for (const r of [ZERO_MODEL_SERVER, STOCKED_SERVER, UNMEASURED_SERVER]) {
      const out = describeChatFailure(r, 'a very distinctive upstream message');
      expect(out.text).toContain('a very distinctive upstream message');
    }
  });
});

// ---------------------------------------------------------------------------
// The rule, pinned to the file that states it.
//
// A prose rule nobody checks is a comment. This fails if the sentence is ever
// removed from model-readiness.ts, which is the signal that whoever removed it
// no longer intends to follow it.
// ---------------------------------------------------------------------------

describe('P0-1646 — the rule is still written down where it is enforced', () => {
  it('model-readiness.ts still states the measurement rule', () => {
    const src = fs.readFileSync(
      path.join(ROOT, 'apps/desktop/src/features/chat/model-readiness.ts'),
      'utf8',
    );
    expect(src).toMatch(
      /Anything not measured is `null`, and a `null` makes the sentence say LESS/,
    );
  });
});
