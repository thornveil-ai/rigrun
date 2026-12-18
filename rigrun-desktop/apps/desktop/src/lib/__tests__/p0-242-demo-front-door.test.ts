// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FINISH.md P0-242 / P3-36 — the published demo is the first thing a stranger
// ever sees of RigRun, and it has to complete a round trip.
//
// EVERY ASSERTION BELOW WAS FIRST MEASURED ON A REAL EXPORT, not inferred from
// reading the source. The export was built with
//
//     NEXT_PUBLIC_DEMO_MODE=true NODE_ENV=production \
//     QA_STATIC_DIR=out-demo NEXT_DIST_DIR=out-demo node scripts/qa-build.mjs
//
// and served over HTTP under the `/rigrun` basePath the demo deploys to, then
// driven in a real browser. The console said, verbatim:
//
//     [demo] unmatched GET /health
//     [demo] unmatched GET /api/v1/health
//     [demo] unmatched GET /api/v1/conversations?limit=50
//     [demo] unmatched GET /api/v1/routing/config
//     [demo] unmatched GET /v1/models
//
// and the sidebar rendered "Could not load conversations" — the demo's entire
// gallery of pre-built conversations, which is the thing the demo exists to
// show, unreachable to every visitor.
//
// WHY THESE TESTS AND NOT A SNAPSHOT OF THE ROUTE TABLE
// -----------------------------------------------------
// A snapshot records what the table says. What broke here was the table
// disagreeing with (a) the paths the CLIENT emits and (b) the paths the SERVER
// serves, and a snapshot of one side cannot see either. So the model-id test
// reads node_modules and the route tests drive the installed `window.fetch`
// end to end, in the shape the browser client really calls it.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../demo-mode', () => ({ DEMO_MODE: true }));

// WebGPU does not exist under vitest. The status hook is what the interceptor
// branches on, so it is controllable here; nothing else about WebLLM is.
const webllm = vi.hoisted(() => ({ status: 'idle' as string }));
vi.mock('../demo-webllm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../demo-webllm')>();
  return {
    ...actual,
    getWebLLMStatus: () => ({ status: webllm.status, progress: 0, message: '' }),
    streamChat: async function* () {},
    initWebLLM: async () => {},
  };
});

import { installDemoFetchInterceptor } from '../demo-fetch-interceptor';
import { WEBLLM_MODEL_ID } from '../demo-webllm';
import { SCRIPTED_MODEL } from '../demo-data';

/** Drives the interceptor exactly as the browser client does: a bare path. */
async function get(path: string): Promise<Response> {
  return window.fetch(path);
}

describe('P0-242 — the demo answers the paths the client actually calls', () => {
  // Installed ONCE, and never uninstalled. `installDemoFetchInterceptor` is
  // idempotent by design (`if (_installed) return`) because the real app must
  // not double-patch, so a per-test install/restore pair silently leaves the
  // native fetch in place from the second test onwards — which is how the
  // first draft of this file "measured" nine ERR_INVALID_URLs instead of the
  // subject. Exit 2 shape: the harness could not check, and said so by
  // failing on a URL parse rather than on a route.
  beforeAll(() => {
    installDemoFetchInterceptor();
  });

  afterEach(() => {
    webllm.status = 'idle';
  });

  // ---------------------------------------------------------------------
  // The query string.
  //
  // `extractPath` returned a same-origin URL unchanged, so the query rode
  // along into the last path segment and `matchRoute` compared
  // "conversations?limit=50" against "conversations". The absolute-URL branch
  // two lines away read `.pathname` and dropped it — so one request matched
  // and the other did not, decided only by how the caller had spelled the URL.
  // The browser client spells it relative (lib/api.ts, P0-61), which is why
  // the gallery was dead in the published demo and alive in every unit test.
  // ---------------------------------------------------------------------
  it('matches a route when the client appends a query string', async () => {
    const res = await get('/api/v1/conversations?limit=50');
    expect(
      res.status,
      'GET /api/v1/conversations?limit=50 did not match — this is the call that ' +
      'loads the demo gallery, and the sidebar renders "Could not load ' +
      'conversations" when it 404s',
    ).toBe(200);

    const body = await res.json();
    expect(Array.isArray(body.items) ? body.items.length : 0).toBeGreaterThan(0);
  });

  it('matches the same route without a query string', async () => {
    expect((await get('/api/v1/conversations')).status).toBe(200);
  });

  it('drops a fragment as well as a query', async () => {
    expect((await get('/api/v1/conversations#x')).status).toBe(200);
  });

  // ---------------------------------------------------------------------
  // The health paths.
  //
  // The table registered `/v1/health`, which IS NOT A ROUTE ON THE REAL
  // SERVER. go-server/openapi.yaml declares `/health`; server.go registers
  // `/health` and `/api/v1/health` against one handler. So the demo answered a
  // path nobody calls and 404'd both paths everybody calls.
  // ---------------------------------------------------------------------
  it.each(['/health', '/api/v1/health'])(
    'answers %s, the health path the real server serves',
    async (path) => {
      const res = await get(path);
      expect(res.status, `${path} 404s in the demo — it is a real server route`).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('ok');
      // Honest, not decorative: there is no Ollama and no vector store behind
      // a static page, and the fields the UI reads have to say so.
      expect(body.ollama_status).toBe('not_configured');
      expect(body.memory_status).toBe('not_configured');
      // An ABSENT whisper key is a determinate "no" to checkWhisperAvailable().
      // Writing one would light a microphone that cannot transcribe.
      expect(body.whisper).toBeUndefined();

      // An ABSENT rolling_alias means "made no claim", which is the truth for
      // a page with no server. `{ bound: false }` is a POSITIVE claim that
      // rollingAliasDisowned() turns into the full-width banner "Memory layer
      // offline ... context is limited to this turn" — false here (the demo
      // hands WebLLM the whole message array) and the exact P3-42 defect. It
      // was measured on a real export: the first draft of this health body
      // made that banner the demo's opening sentence.
      expect(
        body.rolling_alias,
        'the demo is claiming a disowned alias listener, which fires the ' +
        '"Memory layer offline" banner as the first thing a stranger reads',
      ).toBeUndefined();
    },
  );

  it.each(['/api/v1/routing/config', '/v1/models'])(
    'answers %s, measured unmatched on a real export',
    async (path) => {
      expect((await get(path)).status, `${path} still 404s`).toBe(200);
    },
  );

  // ---------------------------------------------------------------------
  // No fabricated hardware.
  //
  // `/api/v1/health/gpu` served `NVIDIA RTX 4080`, `driver: 550.54.14`, 16 GB
  // VRAM and `memory_percent: 45` to every visitor — a hardware inventory and
  // live telemetry for a machine that does not exist. A browser page cannot
  // read any of it.
  // ---------------------------------------------------------------------
  it.each(['/api/v1/health/gpu', '/api/v1/models/local/status'])(
    '%s reports no GPU rather than inventing one',
    async (path) => {
      const body = await (await get(path)).json();
      expect(body.gpu, 'the demo is claiming to see a GPU it cannot see').toBeNull();
      expect(body.ollama_running).toBe(false);
      expect(JSON.stringify(body)).not.toMatch(/RTX|nvidia|550\.54/i);
      expect(body.warnings.join(' ')).toMatch(/cannot read your GPU/i);
    },
  );

  it('lists only what is actually answering, never an invented install', async () => {
    // Before: three fixed entries — `gemma4:e4b` twice at different sizes, and
    // `gemma4:26b` — each with a `digest:` and a `modified_at`, i.e. a claim
    // that three models are installed on the visitor's machine.
    const idle = await (await get('/api/v1/models/local')).json();
    expect(idle.models, 'the demo is claiming installed models again').toHaveLength(1);
    expect(idle.models[0].name).toBe(SCRIPTED_MODEL);
    expect(idle.models[0].size, 'a scripted responder has no weights').toBe(0);
    expect(JSON.stringify(idle)).not.toMatch(/gemma4:|digest/);

    webllm.status = 'ready';
    const loaded = await (await get('/api/v1/models/local')).json();
    expect(loaded.models).toHaveLength(1);
    expect(loaded.models[0].name).toBe(WEBLLM_MODEL_ID);
  });
});

describe('P3-36 — the demo runs the model it claims, or stops claiming it', () => {
  // A cross-module pin in the P3-361 shape: this reads the OTHER module's
  // source (here, the installed package's own prebuilt list) so the assumption
  // fails loudly when it expires, instead of at runtime in front of a stranger.
  //
  // MODEL_ID was 'Gemma 4-0.6B-q4f16_1-MLC'. That string appears zero times in
  // web-llm 0.2.81; the package ships no "Gemma 4" family at all. So
  // CreateMLCEngine threw on every visit, the badge could never leave its
  // scripted state, and the welcome modal advertised on-device inference that
  // had never once run.
  it('names a model that is actually in WebLLM\'s prebuilt list', () => {
    // Resolved from the vitest root (rigrun-desktop/), where node_modules is.
    const lib = readFileSync(
      resolve(process.cwd(), 'node_modules/@mlc-ai/web-llm/lib/index.js'),
      'utf8',
    );
    // Exit 2, not 1: if the package moved, this test cannot answer the
    // question and must not pretend the id is wrong.
    expect(lib.length, 'could not read @mlc-ai/web-llm — this test cannot check').toBeGreaterThan(1000);
    expect(
      lib.includes('model_id:'),
      'no model_id entries found in web-llm — the prebuilt list moved and this ' +
      'test can no longer answer the question (a gate defect, not a code defect)',
    ).toBe(true);

    expect(
      lib.includes(`"${WEBLLM_MODEL_ID}"`),
      `${WEBLLM_MODEL_ID} is not in web-llm's prebuilt list — CreateMLCEngine will ` +
      'throw and the "LIVE AI DEMO" badge can never be true',
    ).toBe(true);

    // The specific broken value, kept so a revert is caught by name and not
    // only by absence.
    expect(lib.includes('Gemma 4-0.6B-q4f16_1-MLC')).toBe(false);
    expect(WEBLLM_MODEL_ID).not.toMatch(/ /); // an MLC id never contains a space
  });
});
