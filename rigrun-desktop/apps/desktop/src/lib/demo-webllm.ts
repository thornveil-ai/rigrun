// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// WebLLM wrapper — runs Qwen3-0.6B entirely client-side via WebGPU.
// ---------------------------------------------------------------------------

import type { MLCEngine, ChatCompletionChunk } from '@mlc-ai/web-llm';

/**
 * The model this demo runs, verified against WebLLM's own prebuilt list.
 *
 * FINISH.md P3-36. This was `'Gemma 4-0.6B-q4f16_1-MLC'`, a string that does
 * not exist. Checked against the installed package rather than against either
 * claim:
 *
 *   $ grep -c "Gemma 4-0.6B-q4f16_1-MLC" node_modules/@mlc-ai/web-llm/lib/index.js
 *   0
 *   $ grep -o '"Qwen3-0\.6B[^"]*"' node_modules/@mlc-ai/web-llm/lib/index.js | sort -u
 *   "Qwen3-0.6B-q0f16-MLC"  "Qwen3-0.6B-q0f32-MLC"
 *   "Qwen3-0.6B-q4f16_1-MLC"  "Qwen3-0.6B-q4f32_1-MLC"
 *
 * web-llm 0.2.81 ships no "Gemma 4" family at all — its Gemma entries are
 * `gemma-2-*` and `gemma-2b-*`. So `CreateMLCEngine` threw on every visit,
 * status was permanently `error`, and the interceptor fell through to scripted
 * replies while the welcome modal advertised real on-device inference.
 *
 * It is a find-and-replace artefact of the retired no-Qwen rule: an MLC id
 * never contains a space, and the `/no_think` system prompt plus the
 * `<think>` stripping below are Qwen3 behaviours, not Gemma ones. The
 * model-origin restriction was RETIRED 2026-08-22, so restoring the id the
 * surrounding code was written for is a choice on merit, not an exception.
 *
 * The three constants are exported because the demo interceptor answers
 * /api/v1/models/local, /v1/models and /api/v1/models/local/recommended from
 * them. Two hand-written descriptions of one model is how they start
 * disagreeing.
 */
export const WEBLLM_MODEL_ID = 'Qwen3-0.6B-q4f16_1-MLC';
/** `vram_required_MB` for this id in web-llm's own prebuiltAppConfig. */
export const WEBLLM_MODEL_VRAM_MB = 1403.34;
/** Approximate weight download. Reported to the user before they accept it. */
export const WEBLLM_MODEL_BYTES = 370_000_000;

const MODEL_ID = WEBLLM_MODEL_ID;

// System prompt to keep the tiny model focused and concise.
// /no_think disables Qwen3's chain-of-thought reasoning mode which otherwise
// dumps its entire internal monologue into the response.
const SYSTEM_PROMPT = `You are RigRun, a helpful AI assistant. /no_think
Be concise and direct. Give the answer immediately without preamble.
For code questions: provide the code with a brief explanation.
For general questions: answer in 1-3 short paragraphs.
Never narrate your reasoning process. Never say "let me think" or "wait".`;

type WebLLMStatus = 'idle' | 'loading' | 'ready' | 'unsupported' | 'error';

interface StatusInfo {
  status: WebLLMStatus;
  progress: number; // 0-1
  message: string;
}

type ProgressCallback = (info: StatusInfo) => void;

let _engine: MLCEngine | null = null;
let _status: StatusInfo = { status: 'idle', progress: 0, message: '' };
const _listeners = new Set<ProgressCallback>();

function notify() {
  for (const cb of _listeners) {
    try { cb(_status); } catch { /* ignore */ }
  }
}

export function isWebGPUSupported(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator;
}

export function getWebLLMStatus(): StatusInfo {
  return _status;
}

export function onWebLLMProgress(cb: ProgressCallback): () => void {
  _listeners.add(cb);
  // Immediately send current status
  try { cb(_status); } catch { /* ignore */ }
  return () => { _listeners.delete(cb); };
}

export async function initWebLLM(): Promise<void> {
  if (_status.status === 'loading' || _status.status === 'ready') return;

  if (!isWebGPUSupported()) {
    _status = { status: 'unsupported', progress: 0, message: 'WebGPU not supported in this browser' };
    notify();
    return;
  }

  _status = { status: 'loading', progress: 0, message: 'Initializing WebLLM...' };
  notify();

  try {
    // Dynamic import to avoid bundling when not used
    const { CreateMLCEngine } = await import('@mlc-ai/web-llm');

    _engine = await CreateMLCEngine(MODEL_ID, {
      initProgressCallback: (report) => {
        _status = {
          status: 'loading',
          progress: report.progress,
          message: report.text,
        };
        notify();
      },
    });

    _status = { status: 'ready', progress: 1, message: 'Model loaded' };
    notify();
    console.log('[demo] WebLLM ready — model:', MODEL_ID);
  } catch (err) {
    console.error('[demo] WebLLM init failed:', err);
    _status = {
      status: 'error',
      progress: 0,
      message: err instanceof Error ? err.message : 'Failed to load model',
    };
    notify();
  }
}

/**
 * Stream chat completions from the local WebLLM engine.
 * Yields OpenAI-compatible chat.completion.chunk objects.
 *
 * Prepends system prompt with /no_think to disable Qwen3 reasoning mode,
 * and strips any <think> blocks that leak through.
 */
export async function* streamChat(
  messages: Array<{ role: string; content: string }>,
): AsyncGenerator<ChatCompletionChunk> {
  if (!_engine) throw new Error('WebLLM engine not initialized');

  // Build message list: system prompt first, then conversation
  const chatMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...messages.map((m) => ({
      role: m.role as 'user' | 'assistant' | 'system',
      content: m.content,
    })),
  ];

  const completion = await _engine.chat.completions.create({
    messages: chatMessages,
    stream: true,
    temperature: 0.7,
    // Budget must be high because the model may still emit <think> blocks
    // (~300-500 tokens) that get stripped, leaving the visible answer.
    max_tokens: 2048,
  });

  // State machine to strip <think>...</think> blocks from streamed output.
  // The model sometimes ignores /no_think and emits reasoning anyway.
  let insideThink = false;
  let buffer = '';

  /**
   * The held-back tail, emitted as its own content chunk.
   *
   * FINISH.md P3-36, found by driving a real on-device reply rather than by
   * reading this file. Asked "In one sentence, what is the capital of France?"
   * the loaded model produced 56 tokens and the UI rendered
   *
   *     The capital of France is
   *
   * — the answer minus " Paris.", exactly the seven characters the loop below
   * holds back in case a `<think` tag is split across chunks. They were not
   * lost by the hold-back itself but by the ORDER things were yielded in: the
   * model's final chunk carries `finish_reason` and no content, the `!delta`
   * branch forwarded it immediately, and the flush ran AFTER the loop — i.e.
   * after the consumer had already seen the stream end. So EVERY on-device
   * reply silently lost its last seven characters, and a short reply lost its
   * entire point. The "LIVE AI DEMO" badge had never been reachable before
   * this wave, so nothing had ever run this path.
   */
  function flushTail(): ChatCompletionChunk | null {
    if (!buffer || insideThink) return null;
    const content = buffer;
    buffer = '';
    return {
      id: 'flush',
      object: 'chat.completion.chunk',
      created: Date.now(),
      model: MODEL_ID,
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    } as unknown as ChatCompletionChunk;
  }

  for await (const chunk of completion) {
    const c = chunk as ChatCompletionChunk;
    const delta = c.choices?.[0]?.delta?.content;
    if (!delta) {
      // A chunk that ENDS the stream must not overtake text still held back.
      if (c.choices?.[0]?.finish_reason) {
        const tail = flushTail();
        if (tail) yield tail;
      }
      yield c;
      continue;
    }

    buffer += delta;

    // Process buffer to strip <think> blocks
    let output = '';
    while (buffer.length > 0) {
      if (insideThink) {
        const closeIdx = buffer.indexOf('</think>');
        if (closeIdx === -1) {
          // Still inside think block — consume entire buffer
          buffer = '';
          break;
        }
        // Skip past closing tag
        buffer = buffer.slice(closeIdx + 8);
        insideThink = false;
      } else {
        const openIdx = buffer.indexOf('<think>');
        if (openIdx === -1) {
          // No think tag — but keep last 7 chars in buffer in case
          // a partial "<think" is split across chunks
          if (buffer.length > 7) {
            output += buffer.slice(0, -7);
            buffer = buffer.slice(-7);
          }
          break;
        }
        // Emit everything before the tag
        output += buffer.slice(0, openIdx);
        buffer = buffer.slice(openIdx + 7);
        insideThink = true;
      }
    }

    if (output) {
      // Rewrite the chunk's delta content with the filtered output
      const filtered = { ...c };
      filtered.choices = c.choices.map((ch, i) =>
        i === 0 ? { ...ch, delta: { ...ch.delta, content: output } } : ch,
      );
      yield filtered;
    }
  }

  // Safety net for a stream that ends without ever sending a finish_reason.
  // Normally flushTail() has already run above and this is a no-op.
  const tail = flushTail();
  if (tail) yield tail;
}
