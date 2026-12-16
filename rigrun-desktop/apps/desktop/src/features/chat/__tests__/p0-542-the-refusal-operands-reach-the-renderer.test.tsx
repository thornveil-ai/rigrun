// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-542 -- the vision refusal's operands reach a control.
 *
 * WHAT WAS BROKEN, IN THREE LAYERS
 * --------------------------------
 * 1. `urn:rigrun:error:vision:model_cannot_see` has shipped two RFC 7807
 *    extension members since P0-341 -- `model` (what would actually have
 *    answered) and `requested_model` (the routing hint the caller named) --
 *    and `httputil/problems.go` says why in as many words: so a renderer can
 *    "open a picker filtered to vision-capable models instead of reading a
 *    sentence".
 * 2. `packages/network/src/sse-client.ts` read FOUR members off the problem
 *    body and dropped the rest. The vision refusal is produced on the
 *    STREAMING path (server.go:3389, 237 lines above sw.WriteHeaders()), so
 *    that is the transport it actually crosses -- and the operands died there.
 * 3. `model-readiness.ts` carried `offers: []` for the URN, with a comment
 *    saying the control it wanted did not exist.
 *
 * All three are closed here, and the tests below are ordered that way.
 *
 * THE FINDING THAT SHAPED THE PICKER. `modelStore.getModelOptions()` sets
 * `visionCapable` from two lists local to that file, and they DISAGREE with
 * `llm.visionModelPrefixes`, the Go table `refuseImagesModelCannotSee`
 * actually consults: the Go side knows gemma3, gemma4:e4b/26b/31b, claude,
 * gpt-4o and gpt-5; the renderer's list knows none of them. Filtering on the
 * renderer's own table would show an EMPTY picker to a user with gemma3:12b
 * installed -- on the exact machine where the picker is the point. So the
 * picker asks the SERVER, and the test below pins that.
 *
 * No network: `fetch` and `@/lib/api`'s `apiFetch` are stubbed per case.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  describeChatFailure,
  chatErrorEnvelope,
  parseServerRefusal,
  refusalString,
  ALL_CHAT_FAILURE_OFFERS,
  type ModelReadiness,
} from '../model-readiness';
import { SSEClient, SSEHttpError, SSE_PROBLEM_CORE_MEMBERS } from '@rigrun/network';
import { ingestMessage, type Message } from '@rigrun/chat-engine';

// apps/desktop/src/features/chat/__tests__ -> rigrun-desktop
const HERE = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = join(HERE, '..', '..', '..', '..', '..', '..');

/** The exact body the Go server writes for a virtual-name vision refusal. */
const VISION_REFUSAL = {
  type: 'urn:rigrun:error:vision:model_cannot_see',
  title: 'Model Cannot Read Images',
  status: 400,
  detail:
    'auto selects llama3.2:3b on this machine, and llama3.2:3b has no vision capability, ' +
    'so the attached images were not sent. Pick a vision-capable model for this message, ' +
    'or set a vision backend in Settings -> Backend.',
  model: 'llama3.2:3b',
  requested_model: 'auto',
};

const READY: ModelReadiness = {
  backendAnswered: true,
  chatBackend: { state: 'ready', baseUrl: 'http://127.0.0.1:11434', model: 'llama3.2:3b' },
  ollamaInstalled: true,
  ollamaRunning: true,
  installedModelCount: 2,
};

// ---------------------------------------------------------------------------
// 1. THE TRANSPORT
// ---------------------------------------------------------------------------

describe('P0-542 (1) - the SSE transport carries the extension members', () => {
  afterEach(() => vi.unstubAllGlobals());

  async function connectAndCatch(): Promise<unknown> {
    let captured: unknown;
    const client = new SSEClient(
      { url: '/v1/chat/completions', method: 'POST', maxReconnectAttempts: 0 },
      { onEvent: () => {}, onError: (e) => { captured = e; } },
    );
    await client.connect();
    return captured;
  }

  it('the operands survive the boundary the SENTENCE already survived', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify(VISION_REFUSAL), {
            status: 400,
            statusText: 'Bad Request',
            headers: { 'content-type': 'application/problem+json' },
          }),
      ),
    );

    const err = await connectAndCatch();
    expect(err).toBeInstanceOf(SSEHttpError);
    const problem = (err as SSEHttpError).problem;
    expect(problem, 'the problem body itself is recovered (P0-197)').not.toBeNull();
    expect(problem!.type).toBe('urn:rigrun:error:vision:model_cannot_see');
    // THE FINDING. Before this change `extensions` did not exist on SSEProblem
    // and these two members were unreachable without parsing the Detail.
    expect(problem!.extensions).toEqual({ model: 'llama3.2:3b', requested_model: 'auto' });
  });

  it('a document with only core members carries NO extensions object, not an empty one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              type: 'urn:rigrun:error:inference:timeout',
              title: 'Timed Out',
              status: 504,
              detail: 'the model did not answer in time',
              instance: '/v1/chat/completions',
              trace_id: 'abc',
            }),
            { status: 504, headers: { 'content-type': 'application/problem+json' } },
          ),
      ),
    );
    const err = (await connectAndCatch()) as SSEHttpError;
    // Absent and empty are different answers: only the first says "this server
    // sent nothing extra".
    expect(err.problem!.extensions).toBeUndefined();
  });

  it('the two transports agree on which members are CORE', () => {
    // A member added to one list and not the other becomes an extension on one
    // path and a core member on the other -- so `trace_id` would arrive as an
    // operand on the streaming path and not on the fetch path, for the same
    // document. This reads both files rather than trusting that two literal
    // arrays were kept in step by hand (P3-361).
    const api = readFileSync(join(DESKTOP_ROOT, 'apps/desktop/src/lib/api.ts'), 'utf8');
    const m = api.match(/const PROBLEM_CORE_MEMBERS = new Set\(\[([^\]]*)\]\)/);
    expect(m, 'PROBLEM_CORE_MEMBERS is no longer declared as a Set literal in api.ts').not.toBeNull();
    const fromApi = (m![1].match(/'([^']+)'/g) ?? []).map((s) => s.slice(1, -1));
    expect([...fromApi].sort()).toEqual([...SSE_PROBLEM_CORE_MEMBERS].sort());

    // And both agree with the Go side, which is the party that decides what a
    // core member IS (httputil/problem_extensions.go reservedProblemMembers).
    const go = readFileSync(
      join(DESKTOP_ROOT, '..', 'go-server', 'internal/httputil/problem_extensions.go'),
      'utf8',
    );
    const block = go.match(/var reservedProblemMembers = map\[string\]bool\{([\s\S]*?)\}/);
    expect(block, 'reservedProblemMembers is no longer a map literal').not.toBeNull();
    const fromGo = (block![1].match(/"([^"]+)"/g) ?? []).map((s) => s.slice(1, -1));
    expect([...fromGo].sort()).toEqual([...SSE_PROBLEM_CORE_MEMBERS].sort());
  });
});

// ---------------------------------------------------------------------------
// 2. THE VOCABULARY
// ---------------------------------------------------------------------------

describe('P0-542 (2) - the vision refusal now offers a control', () => {
  it('the offer exists in the vocabulary the surface and the gate both read', () => {
    expect(ALL_CHAT_FAILURE_OFFERS).toContain('pick-vision-model');
  });

  it('the refusal produces the offer AND the operands, and still withholds Retry', () => {
    const refusal = parseServerRefusal({ ...VISION_REFUSAL, extensions: { model: 'llama3.2:3b', requested_model: 'auto' } });
    const described = describeChatFailure(READY, 'Request failed.', refusal);

    expect(described.offers).toEqual(['pick-vision-model']);
    expect(described.offerContext).toEqual({ model: 'llama3.2:3b', requested_model: 'auto' });
    // Unchanged and load-bearing: the same request with the same model refuses
    // again by construction, so a Retry button would be a control that cannot
    // work. The picker is not a retry -- it changes the request.
    expect(described.retryWillHelp).toBe(false);
    // The server's own sentence is still the text, verbatim.
    expect(described.text).toContain('auto selects llama3.2:3b on this machine');
  });

  it('refusalString refuses to render a non-string operand into a sentence', () => {
    const r = parseServerRefusal({ ...VISION_REFUSAL, extensions: { model: { name: 'x' }, requested_model: '' } });
    expect(refusalString(r, 'model')).toBeUndefined();
    expect(refusalString(r, 'requested_model')).toBeUndefined();
  });

  it('the operands SURVIVE THE INGESTION BOUNDARY, which is the live path', () => {
    const envelope = chatErrorEnvelope(
      READY,
      'Request failed.',
      parseServerRefusal({ ...VISION_REFUSAL, extensions: { model: 'llama3.2:3b', requested_model: 'auto' } }),
    );
    expect(envelope.offer_context).toEqual({ model: 'llama3.2:3b', requested_model: 'auto' });

    // [[P3-1881]] DELETED `validateMessageContent` and `MessageContentSchema`
    // by owner decision, so the thing that used to be able to strip this field
    // no longer exists. What CAN still drop it is the boundary every stored
    // message actually goes through -- `ingestMessage` rebuilds `content` on
    // any defect and deep-walks it on the happy path. So the assertion moved
    // from the schema nothing ran to the function everything runs.
    const stored = ingestMessage({
      id: 'm1',
      conversation_id: 'c1',
      role: 'assistant',
      content: envelope,
      status: 'failed',
    } as unknown as Message);
    expect(stored.id).toBe('m1'); // not re-minted: the envelope is well formed
    expect((stored.content as { offer_context?: unknown }).offer_context).toEqual({
      model: 'llama3.2:3b',
      requested_model: 'auto',
    });
  });

  it('a failure with no server operands writes NO offer_context at all', () => {
    // Absent and empty are different, and only absent means "the server sent
    // none". Writing `{}` would make an old envelope indistinguishable from a
    // refusal that carried nothing.
    const envelope = chatErrorEnvelope(READY, 'Request failed.', null);
    expect('offer_context' in envelope).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. THE PICKER
// ---------------------------------------------------------------------------

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch,
    // P0-228's mock policy: a spread of @/lib/api must name every export that
    // opens a socket, or the real one survives the spread and a test can reach
    // the owner's live backend on :8787.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('no request may leave this test');
    }),
    getFileApiBase: () => 'http://127.0.0.1:8787/v1',
  };
});

import { VisionModelPicker } from '../components/vision-model-picker';
import { useModelStore } from '@/stores/modelStore';
import { useConversationStore } from '@/stores/conversationStore';

/**
 * Seed the model store with models the RENDERER's own table calls text-only.
 *
 * `isVisionCapableLocal` matches llava / bakllava / llama3.2-vision /
 * moondream / minicpm-v and nothing else, so `gemma3:12b` -- which the Go gate
 * DOES accept -- has `visionCapable: false` in `getModelOptions()`. That is
 * the disagreement this whole design point is about.
 */
function seedModels(names: string[]) {
  useModelStore.setState({
    localModels: names.map((name) => ({
      name,
      size: 1,
      size_human: '1 B',
      digest: 'd',
      modified_at: '',
    })),
    cloudModels: [],
    favoritedCloudModels: [],
  } as never);
}

describe('P0-542 (3) - the picker asks the party whose answer decides the outcome', () => {
  beforeEach(() => {
    apiFetch.mockReset();
    seedModels(['gemma3:12b', 'llama3.2:3b']);
    useConversationStore.setState({ activeConversationId: 'conv-1' } as never);
  });
  afterEach(() => cleanup());

  it('offers gemma3:12b on the SERVER\'s answer, holding no table of its own', async () => {
    // THIS USED TO ASSERT `visionCapable === false`, i.e. that the renderer's
    // own table called this model text-only, in order to show the picker must
    // ask the server rather than trust that table. FINISH.md P0-2680 DELETED
    // the table: `GET /v1/models/local` now carries `vision` per model from
    // `llm.VisionSupport` — the same call the gate that refuses an image makes
    // — and `VISION_LOCAL_PREFIXES` / `isVisionCapableLocal` are gone.
    //
    // So the answer is now `undefined`, not `false`, and that is the point:
    // absent maps to UNKNOWN, which is what makes the third state P0-355 and
    // P0-431 built reachable on the local branch for the first time.
    //
    // The assertion is replaced by the stronger invariant the deletion bought
    // rather than relaxed to accept the new value: the renderer must hold NO
    // opinion of its own here. This fails the moment anyone reintroduces a
    // local prefix table, which is the regression P0-2680 exists to prevent.
    expect(
      useModelStore.getState().getModelOptions().find((o) => o.backendId === 'gemma3:12b')
        ?.visionCapable,
      'the renderer has an opinion about local vision again. P0-2680 deleted the fifth ' +
        'table so that the answer from the server is the only one; an opinion here can ' +
        'only disagree with the gate that actually refuses the image.',
    ).toBeUndefined();
    apiFetch.mockImplementation(async (path: string) =>
      path.includes('gemma3') ? { vision: true } : { vision: false },
    );

    render(
      <VisionModelPicker context={{ model: 'llama3.2:3b', requested_model: 'auto' }} />,
    );

    await waitFor(() =>
      expect(screen.queryByTestId('vision-model-option-local/gemma3:12b')).not.toBeNull(),
    );
    // And the model the server just refused is NOT on offer.
    expect(screen.queryByTestId('vision-model-option-local/llama3.2:3b')).toBeNull();
  });

  it('names BOTH the hint and what it resolved to, because the user typed neither', async () => {
    apiFetch.mockResolvedValue({ vision: true });
    render(<VisionModelPicker context={{ model: 'llama3.2:3b', requested_model: 'auto' }} />);
    await waitFor(() =>
      expect(screen.queryByText(/auto selects llama3\.2:3b on this machine/)).not.toBeNull(),
    );
  });

  it('a model the server could not be asked about is COUNTED, not silently dropped', async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path.includes('gemma3')) throw new Error('offline');
      return { vision: false };
    });

    render(<VisionModelPicker context={{ model: 'llama3.2:3b' }} />);
    await waitFor(() => expect(screen.queryByTestId('vision-model-unchecked')).not.toBeNull());
    expect(screen.getByTestId('vision-model-unchecked').textContent).toContain('1');
    // Nothing was offered, and the empty state says so rather than pretending
    // the list is complete.
    expect(screen.queryByTestId('vision-model-none')).not.toBeNull();
  });

  it('choosing a model re-points THIS conversation and then asks for a re-send', async () => {
    apiFetch.mockResolvedValue({ vision: true });
    const updateConversation = vi.fn().mockResolvedValue(undefined);
    useConversationStore.setState({ activeConversationId: 'conv-1', updateConversation } as never);
    const onChosen = vi.fn();

    render(<VisionModelPicker context={{ model: 'llama3.2:3b' }} onChosen={onChosen} />);
    const btn = await screen.findByTestId('vision-model-option-local/gemma3:12b');
    fireEvent.click(btn);

    await waitFor(() => expect(onChosen).toHaveBeenCalled());
    // The SAME call the composer's model selector makes, with the composite UI
    // id rather than the backend id -- resolveModel() maps one to the other,
    // and passing the wrong one would set the conversation to a model the
    // selector cannot display.
    expect(updateConversation).toHaveBeenCalledWith('conv-1', { model: 'local/gemma3:12b' });
  });

  it('with no open conversation it says so rather than appearing to work', async () => {
    apiFetch.mockResolvedValue({ vision: true });
    useConversationStore.setState({ activeConversationId: null } as never);
    const onChosen = vi.fn();

    render(<VisionModelPicker context={{ model: 'llama3.2:3b' }} onChosen={onChosen} />);
    fireEvent.click(await screen.findByTestId('vision-model-option-local/gemma3:12b'));

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeNull());
    expect(onChosen).not.toHaveBeenCalled();
  });
});
