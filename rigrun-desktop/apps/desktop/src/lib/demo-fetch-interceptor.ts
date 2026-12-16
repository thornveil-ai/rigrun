// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEMO_MODE } from './demo-mode';
import { matchResponse, DEMO_CONVERSATIONS, SCRIPTED_MODEL, type DemoArtifact } from './demo-data';
import { demoManager } from './demo-conversation-manager';
import {
  getWebLLMStatus,
  streamChat,
  WEBLLM_MODEL_ID,
  WEBLLM_MODEL_BYTES,
  WEBLLM_MODEL_VRAM_MB,
} from './demo-webllm';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function randomBetween(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

let _idSeq = 0;
function chatcmplId(): string {
  return `chatcmpl-demo-${Date.now()}-${++_idSeq}`;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/**
 * FINISH.md P0-155 -- a route that exists in order to REFUSE.
 *
 * Every other entry in the table below answers with a plausible body, because
 * every other entry describes something the demo can honestly do in one page:
 * a conversation list, a model catalogue, a streamed reply. Share cannot be
 * done in one page at all. A share link is a URL somebody else opens, against a
 * server that counts its views and can revoke it; a link minted in a tab that
 * is discarded on refresh addresses nothing, and answering 200 with one would
 * be a forged capability -- the exact fallback P0-103 and P0-149 exist to
 * forbid.
 *
 * It is also not left to the unmatched-route branch at the bottom. That branch
 * answers `404 {"error":"not found"}`, which says the demo is missing a feature
 * it has, rather than that this build cannot do it and why. 501 Not
 * Implemented, with the reason in the body, is the honest wire answer -- and it
 * is here so that a caller which bypasses share-utils entirely still gets the
 * reason instead of a shrug.
 *
 * The refusal that users actually meet is share-utils.ts's; nothing in the
 * product reaches this, because sanitizeConversationIdForAPI() rejects a
 * `demo-` id before any fetch. That is why this is the third layer and not the
 * first.
 */
function demoCannotShare(): Response {
  return jsonResponse(
    {
      error: 'not_available_in_demo',
      detail:
        'Sharing is unavailable in the demo. A share link is served, counted and revoked by ' +
        "RigRun's own server, and this demo runs entirely inside the page with no server " +
        'behind it. No link was created.',
    },
    501,
  );
}

/**
 * Strips the host prefix (e.g. `http://127.0.0.1:8787`) AND the query string,
 * returning just the pathname. Also handles bare paths that already start
 * with `/`.
 *
 * FINISH.md P0-242. The relative branch used to `return url` unchanged, so a
 * same-origin call carrying a query string was matched with the query still
 * attached to its last segment. The absolute branch, two lines below, read
 * `.pathname` and dropped it — so the same request matched or did not match
 * depending only on whether the client happened to build an absolute URL.
 *
 * It did not match, because the browser client emits same-origin relative
 * paths by design (see the P0-61 note at the top of lib/api.ts). Measured on a
 * real demo export: `[demo] unmatched GET /api/v1/conversations?limit=50`,
 * which is the ONE call that loads the demo's pre-built conversations, and the
 * sidebar rendered "Could not load conversations". The published demo's entire
 * gallery — every scripted conversation it exists to show — was unreachable to
 * a stranger, and the route to serve it was registered and correct.
 *
 * Query strings are dropped rather than matched on: no route in the table
 * varies by query, and a handler that needs one can read it from `url` itself.
 */
function extractPath(url: string): string {
  if (url.startsWith('/')) {
    // Cut at the first `?` or `#`, whichever comes first.
    const end = url.search(/[?#]/);
    return end === -1 ? url : url.slice(0, end);
  }
  try {
    return new URL(url).pathname;
  } catch {
    // If URL parsing fails, try to strip everything before the first /path
    const idx = url.indexOf('/', url.indexOf('//') + 2);
    const rest = idx >= 0 ? url.slice(idx) : url;
    const end = rest.search(/[?#]/);
    return end === -1 ? rest : rest.slice(0, end);
  }
}

/**
 * Splits text into word-boundary tokens suitable for simulated streaming.
 *
 * - Spaces attach to the *following* word so the stream renders naturally.
 * - Newlines are emitted as separate tokens.
 *
 * Example: `"Hello world\nGoodbye"` -> `["Hello ", "world", "\n", "Goodbye"]`
 */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let current = '';

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (ch === '\n') {
      if (current) {
        tokens.push(current);
        current = '';
      }
      tokens.push('\n');
    } else if (ch === ' ') {
      // Space starts a new token (attaching to the next word). Flush current
      // first, then begin a new token that starts with a space.
      if (current) {
        tokens.push(current);
      }
      current = ' ';
    } else {
      current += ch;
    }
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// Route matching
// ---------------------------------------------------------------------------

type RouteHandler = (params: Record<string, string>, init: RequestInit) => Response | Promise<Response>;

interface Route {
  method: string;
  pattern: string;       // e.g. "/api/v1/conversations/:id/messages/:msgId"
  segments: string[];     // pre-split
  handler: RouteHandler;
}

function buildSegments(pattern: string): string[] {
  return pattern.split('/').filter(Boolean);
}

function matchRoute(
  routes: Route[],
  method: string,
  path: string,
): { handler: RouteHandler; params: Record<string, string> } | null {
  const pathSegments = path.split('/').filter(Boolean);

  for (const route of routes) {
    if (route.method !== method) continue;
    if (route.segments.length !== pathSegments.length) continue;

    const params: Record<string, string> = {};
    let matched = true;

    for (let i = 0; i < route.segments.length; i++) {
      const rs = route.segments[i];
      const ps = pathSegments[i];
      if (rs.startsWith(':')) {
        params[rs.slice(1)] = ps;
      } else if (rs !== ps) {
        matched = false;
        break;
      }
    }

    if (matched) {
      return { handler: route.handler, params };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Streaming simulator
// ---------------------------------------------------------------------------

async function streamFromWebLLM(
  messages: Array<{ role: string; content: string }>,
): Promise<Response> {
  const id = chatcmplId();
  // FINISH.md P3-36. This said `gemma4:e2b`, which is not the model answering
  // and is not a model at all. The chip under every reply reads this field, so
  // it was attributing the on-device model's output to a different one.
  const model = WEBLLM_MODEL_ID;

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const emit = (line: string) => controller.enqueue(encoder.encode(line));

      // Role delta
      emit(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
        })}\n\n`,
      );

      try {
        let totalTokens = 0;
        for await (const chunk of streamChat(messages)) {
          const choice = chunk.choices?.[0];
          if (!choice) continue;

          const content = choice.delta?.content;
          if (content) {
            totalTokens++;
            emit(
              `data: ${JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                model,
                choices: [{ index: 0, delta: { content }, finish_reason: null }],
              })}\n\n`,
            );
          }

          if (choice.finish_reason) {
            emit(
              `data: ${JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                model,
                choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }],
                usage: {
                  prompt_tokens: 50,
                  completion_tokens: totalTokens,
                  total_tokens: 50 + totalTokens,
                },
              })}\n\n`,
            );
          }
        }
      } catch (err) {
        console.error('[demo] WebLLM streaming error:', err);
      }

      emit(`data: [DONE]\n\n`);
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}

/**
 * Prepended to every scripted reply. See simulateStreaming for why.
 *
 * It states the two things the reader cannot otherwise know — that the text
 * was written in advance, and that it may not address what they asked — and
 * then says what to do about it. "Load the on-device model" is a button
 * already on this page (the welcome modal's), not an errand: per the owner's
 * standing rule, the demo never sends anyone to a terminal, a website or a
 * download page to make it work.
 */
const SCRIPTED_PREFIX =
  '> **Scripted sample — no model is loaded.** This reply was written in ' +
  'advance to show how RigRun renders answers, and it may not address what ' +
  'you asked. Choose **Load AI Model** in the welcome panel to run a real ' +
  'model in this tab and get actual answers.\n\n';

async function simulateStreaming(init: RequestInit): Promise<Response> {
  const body = JSON.parse((init?.body as string) || '{}');
  const messages: Array<{ role: string; content: string }> = body.messages ?? [];
  const userMessage = messages.length > 0 ? messages[messages.length - 1].content : '';

  // Route through WebLLM when available
  if (getWebLLMStatus().status === 'ready') {
    return streamFromWebLLM(messages);
  }

  // No model is loaded. What follows is a script, and it says so.
  //
  // FINISH.md P0-242 / P3-42. This branch used to serve a keyword-matched
  // canned reply under the model name `gemma4:e4b`, with nothing anywhere on
  // screen saying it was written in advance. Measured on a real export: asking
  // **"What is RigRun?"** returned a 700-word essay titled *"Machine Learning
  // — A Quick Overview"*, because `matchResponse` substring-matches `'what is'`
  // and returns the first entry that hits. The match is on a generic phrase,
  // not on the subject, so answering the WRONG question is the normal case and
  // not an edge one — and the reply was attributed to a model that had not run.
  //
  // That is the fabricated-plausible-answer failure this product's demo exists
  // to disprove, sitting in the demo. The script stays — a stranger with no
  // WebGPU still gets to see artifacts, thinking and streaming render — but it
  // is labelled in the message body, which is the one place the reader is
  // already looking, and the model field no longer names a model.
  const matched = matchResponse(userMessage);
  const responseContent: string = SCRIPTED_PREFIX + matched.response;
  const model: string = SCRIPTED_MODEL;
  const thinking: { content: string; summary: string } | undefined = matched.thinking;
  const artifacts: DemoArtifact[] = matched.artifacts ?? [];

  const id = chatcmplId();

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const emit = (line: string) => controller.enqueue(encoder.encode(line));

      // (a) message_start — role delta
      emit(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
        })}\n\n`,
      );

      // (b) Prompt processing delay
      await delay(200);

      // (c) Thinking (optional)
      if (thinking) {
        await delay(300);

        emit(`event: thinking_start\ndata: {}\n\n`);

        // Chunk thinking content into pieces of 6-10 chars
        const thinkText = thinking.content;
        let pos = 0;
        while (pos < thinkText.length) {
          const chunkSize = randomBetween(6, 10);
          const chunk = thinkText.slice(pos, pos + chunkSize);
          pos += chunkSize;
          await delay(randomBetween(20, 35));
          emit(
            `event: thinking_delta\ndata: ${JSON.stringify({ content: chunk })}\n\n`,
          );
        }

        const durationMs = randomBetween(800, 2500);
        emit(
          `event: thinking_stop\ndata: ${JSON.stringify({
            content: thinking.content,
            summary: thinking.summary,
            duration_ms: durationMs,
          })}\n\n`,
        );

        await delay(200);
      }

      // (d) Content tokens
      const tokens = tokenize(responseContent);
      for (const token of tokens) {
        const extraDelay = /[.\n]/.test(token) ? 25 : 0;
        await delay(randomBetween(10, 30) + extraDelay);
        emit(
          `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            model,
            choices: [{ index: 0, delta: { content: token }, finish_reason: null }],
          })}\n\n`,
        );
      }

      // (d2) Artifacts (optional)
      for (const artifact of artifacts) {
        await delay(100);

        // artifact_start
        emit(
          `event: artifact_start\ndata: ${JSON.stringify({
            artifact_id: artifact.id,
            type: artifact.type,
            title: artifact.title,
            ...(artifact.language ? { language: artifact.language } : {}),
          })}\n\n`,
        );

        // artifact_delta — chunk content in pieces of 80-200 chars
        const content = artifact.content;
        let pos = 0;
        while (pos < content.length) {
          const chunkSize = randomBetween(80, 200);
          const chunk = content.slice(pos, pos + chunkSize);
          pos += chunkSize;
          await delay(randomBetween(10, 30));
          emit(
            `event: artifact_delta\ndata: ${JSON.stringify({
              artifact_id: artifact.id,
              content: chunk,
            })}\n\n`,
          );
        }

        // artifact_stop
        await delay(50);
        emit(
          `event: artifact_stop\ndata: ${JSON.stringify({
            artifact_id: artifact.id,
            version: 1,
            messageId: id,
          })}\n\n`,
        );
      }

      // (e) Finish
      const completionTokens = tokens.length;
      emit(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 50,
            completion_tokens: completionTokens,
            total_tokens: 50 + completionTokens,
          },
        })}\n\n`,
      );

      // (f) DONE
      emit(`data: [DONE]\n\n`);

      // (g) Close
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}

// ---------------------------------------------------------------------------
// Auto-title streaming helper
// ---------------------------------------------------------------------------

function simulateAutoTitle(): Response {
  const titles = [
    'Quick Chat Summary',
    'Code Review Help',
    'System Design Question',
    'Data Analysis Task',
    'Debug Session Notes',
  ];
  const title = titles[randomBetween(0, titles.length - 1)];
  const id = chatcmplId();
  // A title picked at random from a list is not a model's output. Same reason
  // as SCRIPTED_MODEL above.
  const model = SCRIPTED_MODEL;

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const emit = (line: string) => controller.enqueue(encoder.encode(line));

      emit(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
        })}\n\n`,
      );

      await delay(100);

      // Emit the title as a single content chunk
      emit(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { content: title }, finish_reason: null }],
        })}\n\n`,
      );

      await delay(50);

      emit(
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
        })}\n\n`,
      );

      emit(`data: [DONE]\n\n`);
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}

// ---------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------

let demoToolApprovalMode: 'ask' | 'sandboxed' | 'all' = 'ask';

/**
 * `HealthResponse` (go-server/internal/server/server.go:6732) for a page with
 * no server behind it. See the health routes in buildRoutes for why each field
 * reads the way it does.
 */
function demoHealthBody(): Record<string, unknown> {
  return {
    status: 'ok',
    version: `demo-${process.env.NEXT_PUBLIC_APP_VERSION ?? '0.0.0'}`,
    ollama_status: 'not_configured',
    cloud_status: 'not_configured',
    cache_enabled: false,
    cache_entries: 0,
    cache_hit_rate: 0,
    fips_mode: false,
    fips_available: false,
    memory_status: 'not_configured',
    // `rolling_alias` IS DELIBERATELY ABSENT, and the first draft of this body
    // got it wrong in a way worth recording.
    //
    // It said `{ bound: false }`, which reads as the obvious truth — this page
    // owns no alias listener. But lib/api.ts documents an asymmetry:
    // `bound: false` is a POSITIVE claim that a server looked and does not own
    // it, and `rollingAliasDisowned()` turns that into the full-width banner
    // "Memory layer offline — chat is using the direct backend. Conversation
    // context is limited to this turn." Measured: registering /health with
    // `bound: false` made that banner the first sentence of the demo — which
    // is FINISH.md P3-42 verbatim, reintroduced by the fix for P0-242.
    //
    // And it is false here. The demo keeps the conversation in
    // demo-conversation-manager and hands WebLLM the whole message array, so
    // context is NOT limited to this turn. An absent key is the value that
    // means "made no claim either way", which is exactly a page with no server
    // behind it to make one. `bound: true` would be a different lie and would
    // route chat at a derived port that does not exist.
    chat_backend: { status: 'resolved', base_url: '' },
  };
}

/**
 * What the demo can actually run, and nothing else.
 *
 * FINISH.md P0-242. This used to return a fixed catalogue of three Ollama
 * installs -- `gemma4:e4b` twice (once at 2.8 GB / 4B and again at 5.2 GB /
 * 8B, the same NAME for two different models, in a picker keyed by name) and
 * `gemma4:26b` -- each with a `digest: 'sha256:demo4b'` in the field that
 * carries a real content hash, and a `modified_at` saying when they were
 * pulled. A stranger reading that screen was being told three models are
 * installed on their machine. None is. `/api/v1/health/gpu` told the same
 * story about their hardware; see demoGpuBody.
 *
 * The list is therefore empty until WebLLM has actually loaded, and then it
 * holds exactly one entry: the model that is answering, under the MLC id it
 * really has. `size` is the weight download WebLLM reports for it, which is a
 * measured number and not a decoration.
 */
function demoLocalModels(): Array<Record<string, unknown>> {
  if (getWebLLMStatus().status === 'ready') {
    return [
      {
        name: WEBLLM_MODEL_ID,
        size: WEBLLM_MODEL_BYTES,
        size_human: '~370 MB',
        modified_at: null,
        parameter_size: '0.6B',
        tier: 'quick',
      },
    ];
  }
  // Nothing is installed, and the one thing answering is the script. It is
  // listed so the composer's model chip resolves to it rather than rendering
  // "Unknown Model" over a name it cannot find — and the name it resolves to
  // is itself the disclosure. `size: 0` because nothing has been downloaded.
  return [
    {
      name: SCRIPTED_MODEL,
      size: 0,
      size_human: '—',
      modified_at: null,
      parameter_size: '—',
      tier: 'quick',
    },
  ];
}

/**
 * Hardware the demo can see, which is none.
 *
 * FINISH.md P0-242. This body was `NVIDIA RTX 4080`, `driver: '550.54.14'`,
 * 16 GB VRAM, `memory_percent: 45`, `ollama_running: true` and a running
 * `gemma4:e4b` -- a hardware inventory and live telemetry for a machine that
 * does not exist, served to every visitor regardless of what they are actually
 * running on. It is the same class of fabrication as the seven invented
 * citations this wave removed from demo-data, and worse in one respect: a
 * citation can be checked, whereas "your GPU" cannot be argued with.
 *
 * A browser page cannot see a GPU model, a driver version or VRAM usage, so
 * the honest answer is that it does not know, plus one warning saying why.
 * `warnings` is the field the UI already renders for exactly this.
 */
function demoGpuBody(): Record<string, unknown> {
  return {
    gpu: null,
    memory_percent: null,
    memory_total_mb: null,
    memory_used_mb: null,
    running_models: [],
    ollama_running: false,
    warnings: [
      'This is the browser demo. It has no Ollama and cannot read your GPU, ' +
      'driver or VRAM — install RigRun to see your own hardware.',
    ],
  };
}

function buildRoutes(): Route[] {
  const r = (method: string, pattern: string, handler: RouteHandler): Route => ({
    method,
    pattern,
    segments: buildSegments(pattern),
    handler,
  });

  return [
    // ---- Static routes ----

    r('GET', '/v1/desktop/config', () =>
      jsonResponse({ auth_enabled: false, demo_mode: true }),
    ),

    // ---- Health ----
    //
    // FINISH.md P0-242. This table registered `/v1/health` and nothing else.
    // `/v1/health` IS NOT A ROUTE ON THE REAL SERVER -- go-server/openapi.yaml
    // declares `/health`, and server.go registers `/health` and
    // `/api/v1/health` against the same handler. So the demo answered a path
    // nobody calls and 404'd both paths everybody calls. Measured on a real
    // export: `[demo] unmatched GET /health` and `[demo] unmatched GET
    // /api/v1/health`, which is why the composer's microphone read "Voice
    // status unknown -- the backend did not answer".
    //
    // The body is `HealthResponse` (server.go:6732), field for field, and every
    // field says what is TRUE of a page with no server behind it. Nothing here
    // is decorative: `ollama_status` and `cloud_status` are `not_configured`
    // because there is no Ollama and no cloud key; `memory_status` is
    // `not_configured` because there is no vector store; `whisper` is OMITTED
    // because the handler holds it as a pointer with omitempty and only writes
    // it when transcription is configured -- and checkWhisperAvailable() reads
    // an absent key as a determinate no, which is the honest answer here.
    // Inventing a `whisper: {status: 'enabled'}` would light a microphone that
    // cannot transcribe.
    r('GET', '/health', () => jsonResponse(demoHealthBody())),
    r('GET', '/api/v1/health', () => jsonResponse(demoHealthBody())),

    r('GET', '/api/v1/health/gpu', () => jsonResponse(demoGpuBody())),

    r('GET', '/api/v1/models/local', () =>
      jsonResponse({ models: demoLocalModels() }),
    ),

    r('GET', '/api/v1/models/cloud', () =>
      jsonResponse({ configured: false, models: [] }),
    ),

    // FINISH.md P0-242. Both measured unmatched on a real export.
    //
    // `/v1/models` is the OpenAI-compatible catalogue (openapi.yaml:777). It is
    // answered from the SAME list as /api/v1/models/local rather than a second
    // hand-written one — two lists of the demo's models is how they start
    // disagreeing.
    r('GET', '/v1/models', () =>
      jsonResponse({
        object: 'list',
        data: demoLocalModels().map((m) => ({
          id: m.name,
          object: 'model',
          owned_by: 'rigrun-demo',
        })),
      }),
    ),

    // `/api/v1/routing/config` is `RoutingConfig` (openapi.yaml:2719), all nine
    // required fields. Every number is 0 and every flag false because that is
    // TRUE here: the demo bills nothing, has spent nothing, and enforces no
    // budget. `enabled_tiers: ['Local']` is not a preference — it is the only
    // tier a page with no server and no API key can reach, and `paranoid_mode`
    // says the same thing in the field the router actually reads.
    r('GET', '/api/v1/routing/config', () =>
      jsonResponse({
        slider_position: 0,
        enabled_tiers: ['Local'],
        daily_budget_cents: 0,
        paranoid_mode: true,
        daily_spent_cents: 0,
        session_budget_cents: 0,
        session_spent_cents: 0,
        budget_enforced: false,
      }),
    ),

    // FINISH.md P0-242. The recommendation used to be `gemma4:e4b` at
    // "5200 MB VRAM needed" — a sizing judgement about hardware the demo has
    // already said (demoGpuBody) it cannot see. There is exactly one model this
    // page can run, so recommending anything else is advice it cannot support;
    // `null` until that model is loaded is the answer it can support.
    r('GET', '/api/v1/models/local/recommended', () =>
      jsonResponse({
        recommendation: getWebLLMStatus().status === 'ready'
          ? {
              model_name: WEBLLM_MODEL_ID,
              description: 'The only model this browser demo can run.',
              quality: 'quick',
              vram_needed_mb: WEBLLM_MODEL_VRAM_MB,
            }
          : null,
      }),
    ),

    r('GET', '/api/v1/models/local/status', () => jsonResponse(demoGpuBody())),

    r('GET', '/api/v1/projects', () =>
      jsonResponse({ items: [], next_cursor: null }),
    ),

    r('POST', '/api/v1/projects', async (_params, init) => {
      const body = JSON.parse((init?.body as string) || '{}');
      const id = `demo-project-${Date.now()}`;
      const now = new Date().toISOString();
      return jsonResponse({
        id,
        name: body.name ?? 'Untitled Project',
        description: body.description ?? '',
        model: body.model ?? SCRIPTED_MODEL,
        system_prompt: body.system_prompt ?? '',
        created_at: now,
        updated_at: now,
      });
    }),

    r('GET', '/api/v1/projects/:id', (params) =>
      jsonResponse({
        id: params.id,
        name: 'Demo Project',
        description: '',
        model: SCRIPTED_MODEL,
        system_prompt: '',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }),
    ),

    r('PATCH', '/api/v1/projects/:id', async (params, init) => {
      const body = JSON.parse((init?.body as string) || '{}');
      return jsonResponse({
        id: params.id,
        ...body,
        updated_at: new Date().toISOString(),
      });
    }),

    r('DELETE', '/api/v1/projects/:id', () =>
      new Response(null, { status: 204 }),
    ),

    r('GET', '/api/v1/skills', () =>
      jsonResponse({ items: [], next_cursor: null }),
    ),

    r('POST', '/api/v1/skills', async (_params, init) => {
      const body = JSON.parse((init?.body as string) || '{}');
      const id = `demo-skill-${Date.now()}`;
      const now = new Date().toISOString();
      return jsonResponse({
        id,
        name: body.name ?? 'New Skill',
        description: body.description ?? '',
        system_prompt: body.system_prompt ?? '',
        model: body.model ?? null,
        icon: body.icon ?? null,
        created_at: now,
        updated_at: now,
      });
    }),

    r('PATCH', '/api/v1/skills/:id', async (params, init) => {
      const body = JSON.parse((init?.body as string) || '{}');
      return jsonResponse({
        id: params.id,
        ...body,
        updated_at: new Date().toISOString(),
      });
    }),

    r('DELETE', '/api/v1/skills/:id', () =>
      new Response(null, { status: 204 }),
    ),

    r('GET', '/api/v1/connectors', () =>
      jsonResponse({ items: [], total: 0 }),
    ),

    // ---- Dynamic conversation routes ----

    r('GET', '/api/v1/conversations', () =>
      jsonResponse(demoManager.listConversations()),
    ),

    r('POST', '/api/v1/conversations', async (_params, init) => {
      const body = JSON.parse((init?.body as string) || '{}');
      const conv = demoManager.createConversation(body.title ?? '', body.model ?? SCRIPTED_MODEL);
      return jsonResponse(conv);
    }),

    r('GET', '/api/v1/conversations/:id', (params) => {
      const conv = demoManager.getConversation(params.id);
      if (!conv) return jsonResponse({ error: 'not found' }, 404);
      return jsonResponse(conv);
    }),

    r('PATCH', '/api/v1/conversations/:id', async (params, init) => {
      const body = JSON.parse((init?.body as string) || '{}');
      const updated = demoManager.updateConversation(params.id, body);
      if (!updated) return jsonResponse({ error: 'not found' }, 404);
      return jsonResponse(updated);
    }),

    r('DELETE', '/api/v1/conversations/:id', (params) => {
      demoManager.deleteConversation(params.id);
      return new Response(null, { status: 204 });
    }),

    r('GET', '/api/v1/conversations/:id/messages', (params) =>
      jsonResponse(demoManager.getMessages(params.id)),
    ),

    r('POST', '/api/v1/conversations/:id/messages', async (params, init) => {
      const body = JSON.parse((init?.body as string) || '{}');
      const role = body.role ?? 'user';
      const contentText = body.content?.text ?? '';
      const parentId = body.parent_id ?? null;
      const msg = demoManager.addMessage(params.id, role, contentText, parentId);
      return jsonResponse(msg);
    }),

    r('DELETE', '/api/v1/conversations/:id/messages/:msgId', () =>
      new Response(null, { status: 204 }),
    ),

    // P0-155. All three share verbs, refused with the reason. See
    // demoCannotShare above for why this is a refusal and not a fixture.
    r('GET', '/api/v1/conversations/:id/share', demoCannotShare),
    r('POST', '/api/v1/conversations/:id/share', demoCannotShare),
    r('DELETE', '/api/v1/conversations/:id/share/:shareId', demoCannotShare),

    r('GET', '/api/v1/tools/approval-mode', () =>
      jsonResponse({ tool_approval_mode: demoToolApprovalMode }),
    ),
    r('PUT', '/api/v1/tools/approval-mode', (_params, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { tool_approval_mode?: string };
      if (
        parsed.tool_approval_mode === 'ask' ||
        parsed.tool_approval_mode === 'sandboxed' ||
        parsed.tool_approval_mode === 'all'
      ) {
        demoToolApprovalMode = parsed.tool_approval_mode;
        return jsonResponse({ tool_approval_mode: demoToolApprovalMode });
      }
      return jsonResponse({ status: 400 }, 400);
    }),
    r('GET', '/v1/tools/approval-mode', () =>
      jsonResponse({ tool_approval_mode: demoToolApprovalMode }),
    ),
    r('PUT', '/v1/tools/approval-mode', (_params, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { tool_approval_mode?: string };
      if (
        parsed.tool_approval_mode === 'ask' ||
        parsed.tool_approval_mode === 'sandboxed' ||
        parsed.tool_approval_mode === 'all'
      ) {
        demoToolApprovalMode = parsed.tool_approval_mode;
        return jsonResponse({ tool_approval_mode: demoToolApprovalMode });
      }
      return jsonResponse({ status: 400 }, 400);
    }),

    r('GET', '/api/v1/conversations/:id/artifacts', (params) => {
      const conv = DEMO_CONVERSATIONS.find((c) => c.id === params.id);
      const now = new Date().toISOString();
      if (!conv) return jsonResponse({ artifacts: [], total: 0 });
      const artifacts = conv.messages
        .filter((m) => m.artifacts && m.artifacts.length > 0)
        .flatMap((m) =>
          (m.artifacts ?? []).map((a) => ({
            id: a.id,
            conversationId: params.id,
            type: a.type,
            title: a.title,
            language: a.language,
            currentVersion: 1,
            versions: [
              {
                id: `${a.id}-v1`,
                version: 1,
                content: a.content,
                language: a.language,
                title: a.title,
                createdAt: now,
                messageId: m.id,
              },
            ],
            createdAt: now,
            updatedAt: now,
          })),
        );
      return jsonResponse({ artifacts, total: artifacts.length });
    }),
  ];
}

// ---------------------------------------------------------------------------
// Chat completions handler (auto-title detection + main streaming)
// ---------------------------------------------------------------------------

function isAutoTitleRequest(body: Record<string, unknown>): boolean {
  const messages = body.messages as Array<{ role: string; content: string }> | undefined;
  if (!messages || messages.length > 3) return false;

  const firstContent = messages[0]?.content ?? '';
  const lc = firstContent.toLowerCase();
  return lc.includes('generate a title') || lc.includes('title');
}

async function handleChatCompletions(init: RequestInit): Promise<Response> {
  const body = JSON.parse((init?.body as string) || '{}');

  if (isAutoTitleRequest(body)) {
    return simulateAutoTitle();
  }

  return simulateStreaming(init);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

let _installed = false;

/**
 * Monkey-patches `window.fetch` to intercept all API calls and return mock
 * responses. Must be called before React mounts so that the initial
 * `/v1/desktop/config` check in page.tsx is intercepted.
 *
 * Safe to call multiple times (only installs once).
 */
export function installDemoFetchInterceptor(): void {
  if (_installed) return;
  if (!DEMO_MODE) return;
  if (typeof window === 'undefined') return;

  _installed = true;

  const routes = buildRoutes();

  // THERE IS DELIBERATELY NO HANDLE ON THE REAL fetch.
  //
  // This line used to be `const originalFetch = window.fetch;`, unused, which
  // eslint had been reporting as dead for as long as it has existed. It is
  // removed rather than silenced: the demo's one hard guarantee is that no
  // request leaves the page, and a saved reference to the native fetch is an
  // escape hatch sitting one `||` away from being taken the next time an
  // unmatched route looks inconvenient. Nothing to reach for means nothing to
  // reach for. An unmatched route 404s below and says so in the console.
  window.fetch = function demoFetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request).url;

    const method = (init?.method ?? 'GET').toUpperCase();
    const path = extractPath(url);

    // Handle chat completions separately (needs body inspection)
    if (path === '/v1/chat/completions' && method === 'POST') {
      return handleChatCompletions(init ?? {});
    }

    // Try route table
    const match = matchRoute(routes, method, path);
    if (match) {
      const result = match.handler(match.params, init ?? {});
      return result instanceof Promise ? result : Promise.resolve(result);
    }

    // Unmatched — 404 (never hit real network in demo mode)
    console.warn(`[demo] unmatched ${method} ${path}`);
    return Promise.resolve(jsonResponse({ error: 'not found', path }, 404));
  } as typeof window.fetch;

  console.log('[demo] fetch interceptor installed');
}
