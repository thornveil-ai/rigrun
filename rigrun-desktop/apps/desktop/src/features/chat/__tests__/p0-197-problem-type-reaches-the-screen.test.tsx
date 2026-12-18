// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-197 — a seam to nowhere, closed.
//
// THE GENERAL RULE THIS FILE EXISTS TO ENFORCE
// --------------------------------------------
// A PROBLEM TYPE NO RENDERER READS IS NOT AN API, IT IS A COMMENT.
//
// WHAT WAS BROKEN
// ---------------
// 40C's routing fix made the server refuse with
// `urn:rigrun:error:routing:no_provider_available` and a body naming BOTH
// facts and BOTH fixes, and its report told the next agent to key an offer
// button on it. 41A went to use it and found two layers had already destroyed
// it:
//
//   1. packages/network/sse-client.ts threw `SSE connection failed:
//      ${status} ${statusText}` and never read the body.
//   2. useStreamingChat.humanizeStreamError mapped every /\b503\b/ to
//      "The chat service is overloaded. Try again in a moment."
//
// and `grep urn:rigrun:error` across the whole renderer returned exactly one
// file: `generated/api-types.ts`. A generated declaration, not a caller.
//
// Third wave in a row where a correct reason died at a different boundary —
// at the screen (P0-185), at the IPC (P0-184's dropped `detail`), and now in a
// catch block. Each time, the layer that drops the fact is not the layer that
// produced it, so nothing in the producing layer's tests can notice. That is
// why PART FOUR reads the GO SOURCE: a renderer-only assertion could not have
// caught any of the three.
//
// WHAT 41A DID, AND WHY IT IS NOT BEING UNDONE
// --------------------------------------------
// 41A keyed its offers on the readiness measurement instead, which covers the
// real and common case — a machine with no model server — and reported rather
// than editing two shared files mid-wave. That path is the DEFAULT here and is
// asserted intact in PART THREE. The refusal is the exception that outranks
// it, and it has to outrank it: on a machine whose model server is up and
// healthy, readiness says "not a missing-model problem, offers: []" and is
// right about the machine while saying nothing about the turn.
//
// SAFETY
// ------
// `fetch` RECORDS AND THROWS and `escaped` is asserted empty in afterEach, so
// nothing here can reach the owner's backend on :8787 or Ollama on 11434.
// Every error object is manufactured in this file.
// ---------------------------------------------------------------------------

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mocks — declared before the subject is imported. Same set P0-194 needs to
// render a real MessageBubble. The sidebar store is deliberately NOT mocked:
// the offers under test are "open this screen", and the assertion is that the
// screen actually opens.
// ---------------------------------------------------------------------------

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    // P0-218: spread the real module so an export added to lib/api.ts cannot
    // silently vanish from this double. P3-372 is the cost of that: an export
    // nobody names is now the LIVE one, so both fetch-calling functions are
    // overridden below -- apiFetchRaw explicitly, even though nothing here
    // calls it today.
    ...actual,
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getChatCompletionsBase: vi.fn().mockReturnValue(''),
    refreshRollingMemoryCache: vi.fn(),
    refreshAuthToken: vi.fn(),
    apiFetch: vi.fn(async () => ({})),
    getToken: vi.fn().mockReturnValue('test-token'),
    setRollingMemoryHealth: vi.fn(),
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

function mockZustandStore(state: Record<string, unknown>) {
  return Object.assign(
    vi.fn((selector?: (s: Record<string, unknown>) => unknown) =>
      selector ? selector(state) : state,
    ),
    { getState: vi.fn(() => state), setState: vi.fn() },
  );
}

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: mockZustandStore({
    conversations: [],
    activeConversationId: 'conv-1',
    activeConversation: null,
    messages: [],
    addMessage: vi.fn(),
    updateConversation: vi.fn(),
  }),
  updateMessagesForConv: vi.fn(),
  getMessagesForConv: vi.fn(() => []),
}));
vi.mock('@/stores/researchStore', () => ({
  useResearchStore: mockZustandStore({
    phase: 'idle',
    conversationId: null,
    setError: vi.fn(),
    hydrateFromMessageMetadata: vi.fn(),
  }),
}));
vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: mockZustandStore({ open: vi.fn(), close: vi.fn() }),
}));
vi.mock('@/stores/codegenStore', () => ({ useCodegenStore: mockZustandStore({}) }));
// P0-225: the REAL toolsStore, not a two-field invention of it.
//
// The double this replaces was `{ isAgenticActive, completeAgentic }`, and
// useSendMessage.ts calls `store.addToolCall()`, `store.completeToolCall()` and
// `store.requestApproval()` on the same object (useSendMessage.ts onToolEvent).
// All three were `undefined`, inside a fire-and-forget SSE handler where the
// TypeError lands in a promise nobody awaits — P0-218's shape, on the path
// P3-370 was found on. Seeding the real store cannot drift from it, and a seed
// naming a field the store does not have is a typecheck error.
// See stores/__tests__/support/seed-store.ts.
import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';

beforeEach(() => {
  seedStore(useToolsStore, { isAgenticActive: false });
});
vi.mock('@/stores/artifactStore', () => ({ useArtifactStore: mockZustandStore({}) }));
vi.mock('@/stores/imagegenStore', () => ({ useImagegenStore: mockZustandStore({}) }));
vi.mock('@/stores/projectStore', () => ({
  useProjectStore: mockZustandStore({ activeProjectId: null, getProjectContext: vi.fn() }),
}));
vi.mock('@/stores/skillsStore', () => ({ useSkillsStore: mockZustandStore({ skills: [] }) }));
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({
    sendMessage: vi.fn(),
    regenerateResponse: vi.fn(),
    isSpeculative: false,
    cancel: vi.fn(),
  }),
}));

import { MessageBubble } from '@/features/chat/components/message-bubble';
import {
  chatErrorEnvelope,
  describeChatFailure,
  isKnownRefusalType,
  parseServerRefusal,
  refusalAnswer,
  ALL_CHAT_FAILURE_OFFERS,
  KNOWN_REFUSAL_TYPES,
  NOTHING_MEASURED,
  type ModelReadiness,
  type ServerRefusal,
} from '@/features/chat/model-readiness';
import {
  humanizeStreamError,
  streamErrorRefusal,
} from '@/features/chat/useStreamingChat';
import { useSidebarStore } from '@/stores/sidebarStore';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The refusal body the Go server writes for P0-186's two-fact case. */
const NO_PROVIDER: ServerRefusal = {
  type: 'urn:rigrun:error:routing:no_provider_available',
  title: 'No Model Available',
  status: 503,
  detail:
    'no provider available. Two different things fix this, and RigRun does both itself: ' +
    'Settings -> Models installs and starts a local model for you, ' +
    'and Settings -> Cloud takes an OpenRouter API key. Nothing was substituted.',
};

/**
 * THE SENTENCE THAT USED TO REPLACE ALL OF IT.
 *
 * Quoted verbatim from `humanizeStreamError`'s 503 branch, which is still
 * there and still correct for an actual overload. It must no longer be what a
 * refusal produces.
 */
const FLATTENED = 'The chat service is overloaded. Try again in a moment.';

/**
 * The machine in the state that makes this row hard: a model server IS up.
 *
 * Readiness classifies this `model-server-up` and offers nothing, which is the
 * correct answer to "what is wrong with this machine" and the wrong answer to
 * "why did this turn fail".
 */
const HEALTHY: ModelReadiness = {
  ...NOTHING_MEASURED,
  backendAnswered: true,
  chatBackend: { state: 'ready', baseUrl: 'http://127.0.0.1:11434', model: 'gemma4:e4b' },
};

/** No model server at all — 41A's case, which must keep working unchanged. */
function noModelServer(extra: Partial<ModelReadiness> = {}): ModelReadiness {
  return {
    ...NOTHING_MEASURED,
    backendAnswered: true,
    chatBackend: { state: 'none', detail: 'no model server answered; still checking every 30s' },
    ...extra,
  };
}

/** The error shape `useStreamingChat.onError` hands to `useSendMessage`. */
function wrappedStreamError(problem: ServerRefusal | null): Error {
  const raw = Object.assign(new Error('SSE connection failed: 503 Service Unavailable'), {
    name: 'SSEHttpError',
    problem,
  });
  const friendly = humanizeStreamError(raw);
  return Object.assign(new Error(friendly), { name: raw.name, cause: raw });
}

let escaped: string[] = [];

beforeEach(() => {
  escaped = [];
  useSidebarStore.setState({ settingsOpen: false, settingsTab: 'general' });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      escaped.push(typeof input === 'string' ? input : String(input));
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).rigrun;
  expect(escaped, 'a request escaped this test').toEqual([]);
});

/** Render the real bubble over a real envelope. */
function renderError(envelope: ReturnType<typeof chatErrorEnvelope>) {
  const message = {
    id: 'msg_a',
    conversation_id: 'conv-1',
    parent_id: 'msg_u',
    active_child_id: null,
    role: 'assistant',
    content: envelope,
    created_at: '2026-09-12T10:00:00Z',
    status: 'failed',
    metadata: null,
  };
  return render(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    <MessageBubble message={message as any} conversationId="conv-1" onRetry={vi.fn()} />,
  );
}

// ===========================================================================
// PART ONE — the catch block stops flattening
// ===========================================================================

describe('P0-197 part one — humanizeStreamError no longer eats the reason', () => {
  it('states the refusal instead of "the chat service is overloaded"', () => {
    const raw = Object.assign(new Error('SSE connection failed: 503 Service Unavailable'), {
      problem: NO_PROVIDER,
    });
    const text = humanizeStreamError(raw);

    expect(
      text,
      'a 503 carrying a routing refusal was still flattened into the overload sentence',
    ).not.toContain(FLATTENED);
    expect(text).toContain('No Model Available');
    expect(text, 'the first of the two fixes was dropped').toContain('Settings -> Models');
    expect(text, 'the second of the two fixes was dropped').toContain('OpenRouter API key');
  });

  it('still says "overloaded" for a 503 that carries no refusal, which is what that branch is for', () => {
    // The branch is not wrong. It was wrong as a CATCH-ALL. A bare 503 from a
    // proxy with no problem body is exactly what it was written to describe,
    // and deleting it would be trading one over-reach for another.
    const bare = new Error('SSE connection failed: 503 Service Unavailable');
    expect(humanizeStreamError(bare)).toBe(FLATTENED);
  });

  it('prefers even an UNRECOGNISED refusal to a status-code guess', () => {
    // The server troubled itself to say something specific. A generic sentence
    // is strictly less true, whatever this build's vocabulary happens to be.
    const future: ServerRefusal = {
      type: 'urn:rigrun:error:routing:some_future_reason',
      title: 'Something Specific',
      status: 503,
      detail: 'a reason this build has never heard of',
    };
    const text = humanizeStreamError(
      Object.assign(new Error('SSE connection failed: 503 Service Unavailable'), {
        problem: future,
      }),
    );
    expect(text).not.toContain(FLATTENED);
    expect(text).toContain('a reason this build has never heard of');
  });

  it('recovers the refusal through the wrapper useStreamingChat builds', () => {
    // The hook rewraps into a NEW Error with the original as `cause`, so the
    // refusal is one hop away by the time useSendMessage sees it. This is the
    // hop that has to work for anything downstream to key on the type.
    const wrapped = wrappedStreamError(NO_PROVIDER);
    const recovered = streamErrorRefusal(wrapped);
    expect(recovered, 'the refusal did not survive the error wrapper').not.toBeNull();
    expect(recovered?.type).toBe('urn:rigrun:error:routing:no_provider_available');
  });

  it('returns null rather than inventing a refusal from an ordinary error', () => {
    expect(streamErrorRefusal(new Error('Failed to fetch'))).toBeNull();
    expect(streamErrorRefusal(null)).toBeNull();
    expect(streamErrorRefusal({ problem: { type: '', status: 503 } })).toBeNull();
    expect(streamErrorRefusal({ problem: { type: 'urn:x' } })).toBeNull();
  });
});

// ===========================================================================
// PART TWO — the type reaches a button a person can press
// ===========================================================================

describe('P0-197 part two — the refusal becomes an offer on screen', () => {
  it('offers BOTH fixes the server named, on a machine whose model server is healthy', () => {
    const envelope = chatErrorEnvelope(HEALTHY, 'ignored', NO_PROVIDER);
    expect(envelope.error_type).toBe('server-refused');
    renderError(envelope);

    // Without the join, this envelope's offers were [] — readiness says
    // `model-server-up`, which is true about the machine and silent about the
    // turn — and the bubble rendered no buttons at all.
    expect(
      screen.getByTestId('chat-error-offer-add-cloud-key').textContent,
      'the cloud half of a two-fix refusal is not on screen',
    ).toBe('Add a cloud API key');
    expect(screen.getByTestId('chat-error-offer-connect-server')).not.toBeNull();
  });

  it('opens Settings -> Models, where the OpenRouter key field is', () => {
    renderError(chatErrorEnvelope(HEALTHY, undefined, NO_PROVIDER));
    fireEvent.click(screen.getByTestId('chat-error-offer-add-cloud-key'));
    expect(useSidebarStore.getState().settingsOpen).toBe(true);
    expect(useSidebarStore.getState().settingsTab).toBe('models');
  });

  it('offers the LOCAL fix too, and only what the measurement licenses', () => {
    // `install-ollama` is a claim about the user's disk. A refusal does not
    // license it; `ollamaInstalled === false` does, and nothing else.
    const absent = chatErrorEnvelope(
      { ...HEALTHY, ollamaInstalled: false, ollamaRunning: false },
      undefined,
      NO_PROVIDER,
    );
    expect(absent.offers).toContain('install-ollama');
    expect(absent.offers).toContain('add-cloud-key');

    const unmeasured = chatErrorEnvelope(HEALTHY, undefined, NO_PROVIDER);
    expect(
      unmeasured.offers,
      'a refusal was allowed to claim Ollama is missing when nothing looked at the disk',
    ).not.toContain('install-ollama');
  });

  it('withholds Retry, because the server declined on configuration a moment does not change', () => {
    const envelope = chatErrorEnvelope(HEALTHY, undefined, NO_PROVIDER);
    expect(envelope.retryable).toBe(false);
    renderError(envelope);
    expect(
      screen.queryByRole('button', { name: /retry message/i }),
      'a Retry that re-runs the same refused decision was offered',
    ).toBeNull();
  });

  it('routes a budget refusal to the panel that holds the budget', () => {
    const budget: ServerRefusal = {
      type: 'urn:rigrun:error:routing:session_budget_exceeded',
      title: 'Session Cloud Budget Exceeded',
      status: 402,
      detail:
        'session budget exceeded. Raise or clear the limit in Settings -> Routing -> Session Budget.',
    };
    renderError(chatErrorEnvelope(HEALTHY, undefined, budget));
    fireEvent.click(screen.getByTestId('chat-error-offer-open-routing-settings'));
    expect(useSidebarStore.getState().settingsTab).toBe('routing');
  });

  it('renders no button for the refusal the server itself could not classify', () => {
    // `routing:failed` is the catch-all. It has a detail and nothing else, so
    // guessing at a screen would be inventing a remedy.
    const envelope = chatErrorEnvelope(
      HEALTHY,
      undefined,
      { type: 'urn:rigrun:error:routing:failed', title: 'Routing Failed', status: 503, detail: 'x' },
    );
    expect(envelope.offers).toEqual([]);
    renderError(envelope);
    expect(screen.queryByTestId('chat-error-offers')).toBeNull();
  });
});

// ===========================================================================
// PART THREE — 41A's path is not disturbed
// ===========================================================================

describe('P0-197 part three — the readiness path stays the default', () => {
  it('is unchanged when no refusal arrived', () => {
    const before = chatErrorEnvelope(noModelServer({ ollamaInstalled: false }), 'Request failed.');
    const withNull = chatErrorEnvelope(
      noModelServer({ ollamaInstalled: false }),
      'Request failed.',
      null,
    );
    expect(withNull).toEqual(before);
    expect(before.offers).toEqual(['install-ollama', 'connect-server']);
    expect(before.error_type).toBe('no-model-server');
  });

  it('falls through to readiness for a refusal type this build does not know', () => {
    // Same rule `parseChatBackend` and `parseChatFailureOffers` already follow:
    // a build meeting a newer server says what it can still measure itself.
    const envelope = chatErrorEnvelope(
      noModelServer({ ollamaInstalled: false }),
      'Request failed.',
      { type: 'urn:rigrun:error:routing:invented_tomorrow', status: 503 },
    );
    expect(envelope.error_type).toBe('no-model-server');
    expect(envelope.offers).toEqual(['install-ollama', 'connect-server']);
  });

  it('keeps every readiness classification reachable', () => {
    // A guard on the ordering: if the refusal branch ever stopped being
    // conditional, these would all collapse into one answer.
    expect(describeChatFailure({ ...NOTHING_MEASURED, backendAnswered: false }).kind).toBe(
      'backend-down',
    );
    expect(describeChatFailure(noModelServer()).kind).toBe('no-model-server');
    expect(describeChatFailure(HEALTHY, 'boom').kind).toBe('model-server-up');
    expect(describeChatFailure(NOTHING_MEASURED).kind).toBe('unknown');
  });
});

// ===========================================================================
// PART FOUR — the gate: a problem type no renderer reads is a comment
// ===========================================================================

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** apps/desktop/src/features/chat/__tests__ -> the repository root. */
const REPO = path.resolve(HERE, '..', '..', '..', '..', '..', '..', '..');
const GO_ROOT = path.join(REPO, 'go-server');
const SERVER_GO = path.join(GO_ROOT, 'internal', 'server', 'server.go');
/** FINISH.md P3-320. The 21 canonical constructors every handler reaches for. */
const PROBLEMS_GO = path.join(GO_ROOT, 'internal', 'httputil', 'problems.go');
/** The routing decision path. `routing:paranoid_mode` lives here and nowhere else. */
const ROUTINGAPI_GO = path.join(GO_ROOT, 'internal', 'server', 'routingapi', 'service.go');

const URN = /urn:rigrun:error:[a-z0-9_]+:[a-z0-9_]+/g;

function urnsIn(file: string): string[] {
  const src = fs.readFileSync(file, 'utf8');
  return [...new Set([...src.matchAll(URN)].map((m) => m[0]))].sort();
}

// ---------------------------------------------------------------------------
// THE GATED SET — FINISH.md P3-320.
//
// P0-197 read `urn:rigrun:error:routing:*` out of server.go and nothing else,
// which was right for seven types and became the reason `paranoid_mode` went
// unanswered: routingapi/service.go writes it, the gate never opened that file,
// and a renderer branch that does not exist cannot be reported missing.
//
// Three sources, each with a reason it is gateable rather than approximate:
//
//   server.go        the chat request path itself. A URN it writes is one a
//                    chat turn can receive by construction.
//   problems.go      the 21 canonical httputil constructors. A CLOSED set in
//                    ONE file, which is what makes "every one of them" a
//                    statement a machine can check in both directions.
//   routingapi       every `routing:*` it writes, for the reason above.
//
// Everything else the Go tree emits is MEASURED and printed below, not gated.
// Demanding a chat bubble answer `sandbox:upload_failed` would be a rule nobody
// could keep, and a rule nobody keeps is an exemption list waiting to happen.
// ---------------------------------------------------------------------------
function gatedGoTypes(): string[] {
  return [
    ...new Set([
      ...urnsIn(SERVER_GO),
      ...urnsIn(PROBLEMS_GO),
      ...urnsIn(ROUTINGAPI_GO).filter((t) => t.startsWith('urn:rigrun:error:routing:')),
    ]),
  ].sort();
}

/** Every `.go` file under go-server, non-test, for the phantom and census checks. */
function goSourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'vendor' || e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) goSourceFiles(p, out);
    else if (e.name.endsWith('.go') && !e.name.endsWith('_test.go')) out.push(p);
  }
  return out;
}

let goTreeCache: { urns: Set<string>; aboutBlank: number; files: number } | null = null;
function goTree() {
  if (goTreeCache) return goTreeCache;
  const urns = new Set<string>();
  let aboutBlank = 0;
  const files = goSourceFiles(path.join(GO_ROOT, 'internal'));
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(URN)) urns.add(m[0]);
    aboutBlank += (src.match(/"about:blank"/g) ?? []).length;
  }
  goTreeCache = { urns, aboutBlank, files: files.length };
  return goTreeCache;
}

describe('P0-197 / P3-320 part four — the renderer reads every type the server writes', () => {
  it('can find the Go sources it is asserting against', () => {
    // A gate that quietly found nothing would report a clean product. Several
    // vacuous gates in as many waves are the reason this assertion exists, and
    // it now guards THREE files rather than one: widening the source set is
    // exactly the move that could make the rest of this block read nothing.
    for (const f of [SERVER_GO, PROBLEMS_GO, ROUTINGAPI_GO]) {
      expect(fs.existsSync(f), `expected Go source at ${f}`).toBe(true);
    }
    expect(
      gatedGoTypes().length,
      'no problem types were found in the gated Go sources — either a path is wrong or ' +
        'the constructors were rewritten, and either way this gate is no longer ' +
        'checking anything',
    ).toBeGreaterThanOrEqual(25);
    expect(goTree().files, 'the Go tree walk found no non-test source').toBeGreaterThan(100);
  });

  it('answers every refusal the gated Go sources can raise', () => {
    const unread = gatedGoTypes().filter((t) => !isKnownRefusalType(t));
    expect(
      unread,
      'the server can refuse a chat turn with these types and this renderer has no ' +
        'answer for them, so they would flatten into a status-code guess. ' +
        'A problem type no renderer reads is not an API, it is a comment: add each ' +
        'to REFUSAL_VOCABULARY in model-readiness.ts with its offers and its ' +
        'retryability.',
    ).toEqual([]);
  });

  it('does not claim to read a type the server cannot produce', () => {
    // The inverse rot: a renderer branch for a URN that was renamed or removed
    // is dead code that reads as coverage.
    //
    // Checked against the WHOLE non-test Go tree rather than the gated three
    // files, and the difference matters: a constructor MOVING between packages
    // is a refactor, not rot, and a phantom check that fired on it would teach
    // people to delete live branches.
    const fromGo = goTree().urns;
    const phantom = KNOWN_REFUSAL_TYPES.filter((t) => !fromGo.has(t));
    expect(
      phantom,
      'these types are handled here and no longer written anywhere in the Go server; ' +
        'the branch is dead and reads as coverage',
    ).toEqual([]);
  });

  it('gives every type it claims to read a sentence, a real offer set, and a DECLARED retryability', () => {
    for (const type of KNOWN_REFUSAL_TYPES) {
      const described = describeChatFailure(HEALTHY, undefined, {
        type,
        title: 'T',
        status: 503,
        detail: 'D',
      });
      expect(described.kind, `${type} did not take the refusal branch`).toBe('server-refused');
      expect(described.text.length, `${type} produced an empty sentence`).toBeGreaterThan(0);

      // P3-320. This assertion used to read `.toBe(false)` for every type, and
      // it was right only because routing was the entire vocabulary. A rate
      // limit expires by the clock and a loading model finishes loading; a
      // build that withholds Retry there removes the one control that works.
      // The value is now compared to what the row DECLARES, so neither a
      // blanket true nor a blanket false can pass.
      expect(described.retryWillHelp, `${type} did not honour its declared retryability`).toBe(
        refusalAnswer(type).retry,
      );

      // An offer token nothing renders is the P0-197 defect one level down: the
      // type reaches a button that does not exist.
      for (const o of described.offers) {
        expect(ALL_CHAT_FAILURE_OFFERS, `${type} offers "${o}", which nothing renders`).toContain(
          o,
        );
      }

      // A reason per row, because a table of 30 with no reasons is a lookup
      // nobody can audit.
      expect(refusalAnswer(type).why.length, `${type} carries no reason`).toBeGreaterThan(20);
    }
  });

  it('holds BOTH retryability values, so a blanket answer cannot pass', () => {
    // A guard on the guard. If some future edit collapsed every row to the same
    // `retry`, the per-type assertion above would still pass while saying
    // nothing — the exact shape of a vacuous gate.
    const retryable = KNOWN_REFUSAL_TYPES.filter((t) => refusalAnswer(t).retry);
    const notRetryable = KNOWN_REFUSAL_TYPES.filter((t) => !refusalAnswer(t).retry);
    expect(retryable.length, 'no refusal is retryable, which was the pre-P3-320 state').toBeGreaterThan(
      0,
    );
    expect(notRetryable.length, 'every refusal became retryable').toBeGreaterThan(0);
    // The two the argument turns on, named so a silent flip is visible here.
    expect(refusalAnswer('urn:rigrun:error:rate_limit:exceeded').retry).toBe(true);
    expect(refusalAnswer('urn:rigrun:error:model:not_ready').retry).toBe(true);
    expect(refusalAnswer('urn:rigrun:error:routing:no_provider_available').retry).toBe(false);
  });

  // -------------------------------------------------------------------------
  // FINISH.md P3-320. A CEILING ON PROBLEMS WITH NO MACHINE-READABLE REASON.
  //
  // `Type: "about:blank"` is RFC 7807 for "no type", and it is a STRONGER
  // statement than an unread URN: such a problem did not fail to reach this
  // pattern, it opted out of it. There is nothing for a renderer to key on, in
  // any build, in any language, ever — only the English sentence.
  //
  // ONE GLOBAL NUMBER, DELIBERATELY WITH NO PER-FILE COUNTS. Copied from the
  // Go-sentence ceiling in scripts/i18n-gate.mjs and for its reason: peers move
  // files mid-wave, and a per-file ledger turns somebody else's rename into
  // this gate's failure. A global ceiling still cannot be raised by accident,
  // which is the property that matters.
  //
  // 163 before this row. conversation_handlers.go held 38 of them — the
  // conversation path, which is what a user is on for the whole session — and
  // every one is now one of the canonical URNs this file already answers:
  // server:unavailable, server:internal, resource:not_found,
  // validation:invalid_body, validation:invalid_parameter. Nothing the user
  // reads changed; a machine-readable reason now travels beside it.
  //
  // 125 -> 103, Wave 49B (P0-289), and this is the DELIBERATE lowering this
  // gate's own failure message asks for rather than a baseline absorbing an
  // improvement. Every one of the 22 is a DELETION, verified against HEAD:
  // internal/server/message_handlers.go held exactly 22 Type:"about:blank"
  // problems and now holds 0. Three of its four handlers -- handleGetMessage,
  // handleUpdateMessage, handleDeleteMessage -- were deleted because they read
  // internal/storage under ~/.rigrun/conversations while every other route on
  // that prefix reads the chat store, so they answered 404 for every
  // conversation in the product. The fourth, handleListMessages, was rewritten
  // onto the chat store and now uses the canonical URNs. Nothing was converted
  // to a weaker problem type and nothing new was added.
  // -------------------------------------------------------------------------
  const ABOUT_BLANK_CEILING = 103;

  it('does not let problems with NO machine-readable reason grow', () => {
    const { aboutBlank } = goTree();
    expect(
      aboutBlank,
      `the Go server writes ${aboutBlank} Type:"about:blank" problem(s), over the ceiling of ` +
        `${ABOUT_BLANK_CEILING}. Such a problem carries an English sentence and NOTHING a ` +
        'renderer can act on, in any language. Give it one of the canonical ' +
        'internal/httputil/problems.go URNs — the vocabulary this file already answers — ' +
        'or lower the ceiling deliberately in the same change.',
    ).toBeLessThanOrEqual(ABOUT_BLANK_CEILING);

    // A ceiling nobody can reach is not a ceiling. If the count has fallen well
    // below it the ceiling is stale and must come down with the work, exactly
    // as i18n-baseline.json may not silently absorb an improvement.
    expect(
      aboutBlank,
      `only ${aboutBlank} left against a ceiling of ${ABOUT_BLANK_CEILING}: the ceiling has ` +
        'gone stale and would absorb a revert. Lower it to the measured number.',
    ).toBeGreaterThan(ABOUT_BLANK_CEILING - 15);
  });

  it('measures what is still OUTSIDE the pattern rather than promising to finish it', () => {
    // FINISH.md P3-320. Not gated, and deliberately so: a chat bubble has no
    // business answering `sandbox:upload_failed`. What IS asserted is that the
    // measurement can still see something — a census that quietly counts zero
    // is how "nothing left to do" gets reported by a broken walk.
    const { urns, aboutBlank } = goTree();
    const gated = new Set(gatedGoTypes());
    const adHoc = [...urns].filter((t) => !gated.has(t)).sort();

    expect(
      adHoc.length,
      'the ad-hoc URN census found nothing, so the walk is broken rather than the work done',
    ).toBeGreaterThan(10);
    expect(
      aboutBlank,
      'the about:blank census found nothing, so the walk is broken rather than the work done',
    ).toBeGreaterThan(10);

    console.log(
      `[P3-320 census] ${KNOWN_REFUSAL_TYPES.length} types answered; ` +
        `${adHoc.length} ad-hoc URN(s) measured and not gated; ` +
        `${aboutBlank} Type:"about:blank" problem(s) with no machine-readable reason at all ` +
        `(ceiling ${ABOUT_BLANK_CEILING}).`,
    );
  });

  // =========================================================================
  // P3-320 — the two families a chat turn hits after routing reach a button.
  //
  // Rendering the REAL MessageBubble over the REAL envelope, for the reason
  // P0-185 gives: asserting that the store held the right string is what let
  // that defect survive. The store held the right thing all along.
  // =========================================================================

  it('turns an expired session into a button that opens Settings -> Account', () => {
    // The most common non-routing failure a chat turn meets. Before P3-320 this
    // was a 401 that `humanizeStreamError` rendered as a status-code guess,
    // under a Retry that could only re-send the same dead token.
    const expired: ServerRefusal = {
      type: 'urn:rigrun:error:authentication:token_expired',
      title: 'Token Expired',
      status: 401,
      detail: 'Access token has expired. Refresh your token or re-authenticate.',
    };
    const envelope = chatErrorEnvelope(HEALTHY, undefined, expired);
    expect(envelope.error_type).toBe('server-refused');
    expect(envelope.retryable, 're-sending an expired token cannot work').toBe(false);

    renderError(envelope);
    expect(
      screen.getByTestId('chat-error-offer-open-account-settings').textContent,
      'the account half of an authentication refusal is not on screen',
    ).toBe('Open account settings');

    fireEvent.click(screen.getByTestId('chat-error-offer-open-account-settings'));
    expect(useSidebarStore.getState().settingsOpen).toBe(true);
    expect(useSidebarStore.getState().settingsTab).toBe('account');
  });

  it('turns a paranoid-mode refusal into a button that opens Settings -> Routing', () => {
    // routingapi/service.go has written this type all along. The Air-gapped
    // switch lives on Settings -> Routing (and the sidebar shield), not Privacy.
    const paranoid: ServerRefusal = {
      type: 'urn:rigrun:error:routing:paranoid_mode',
      title: 'Paranoid Mode',
      status: 403,
      detail: 'Air-gapped mode forbids routing this request to a cloud provider.',
    };
    const envelope = chatErrorEnvelope(HEALTHY, undefined, paranoid);
    expect(envelope.retryable, 'a posture is not changed by pressing Retry').toBe(false);

    renderError(envelope);
    fireEvent.click(screen.getByTestId('chat-error-offer-open-routing-settings'));
    expect(useSidebarStore.getState().settingsTab).toBe('routing');
  });

  it('KEEPS Retry for the refusals a moment actually changes', () => {
    // The half of P3-320 that is not about buttons. P0-192 withholds Retry when
    // pressing it cannot work; the pre-P3-320 code withheld it ALWAYS, because
    // routing was the whole vocabulary. A rate limit expires by the clock.
    const limited = chatErrorEnvelope(HEALTHY, undefined, {
      type: 'urn:rigrun:error:rate_limit:exceeded',
      title: 'Rate Limit Exceeded',
      status: 429,
      detail: 'Rate limit exceeded. Retry after 30 seconds.',
    });
    expect(limited.retryable).toBe(true);
    renderError(limited);
    expect(
      screen.queryByRole('button', { name: /retry message/i }),
      'Retry was withheld from a refusal that expires by the clock',
    ).not.toBeNull();
  });

  it('offers the model browser for a model that is still loading, and keeps Retry with it', () => {
    const loading = chatErrorEnvelope(HEALTHY, undefined, {
      type: 'urn:rigrun:error:model:not_ready',
      title: 'Model Not Ready',
      status: 503,
      detail: "Model 'gemma4:e4b' is loading or unavailable. Try again later.",
    });
    expect(loading.retryable).toBe(true);
    expect(loading.offers).toEqual(['download-model']);
    renderError(loading);
    fireEvent.click(screen.getByTestId('chat-error-offer-download-model'));
    expect(useSidebarStore.getState().settingsTab).toBe('models');
  });

  it('offers nothing for a validation refusal, because no screen the user owns fixes it', () => {
    // The restraint half. A body the server would not parse is this app's bug;
    // sending the user to a settings tab would be inventing a remedy, which is
    // the same failure as offering none where one exists.
    const envelope = chatErrorEnvelope(HEALTHY, undefined, {
      type: 'urn:rigrun:error:validation:invalid_body',
      title: 'Invalid Request Body',
      status: 400,
      detail: 'Request body is malformed or contains invalid JSON.',
    });
    expect(envelope.offers).toEqual([]);
    expect(envelope.retryable).toBe(false);
    renderError(envelope);
    expect(screen.queryByTestId('chat-error-offers')).toBeNull();
  });

  it('narrows a wire body into a refusal, and refuses to invent one', () => {
    expect(parseServerRefusal(NO_PROVIDER)?.type).toBe(NO_PROVIDER.type);
    expect(parseServerRefusal(null)).toBeNull();
    expect(parseServerRefusal('urn:rigrun:error:routing:no_provider_available')).toBeNull();
    expect(parseServerRefusal({ type: 'urn:x' }), 'a body with no status').toBeNull();
    expect(parseServerRefusal({ status: 503 }), 'a body with no type').toBeNull();
  });
});
