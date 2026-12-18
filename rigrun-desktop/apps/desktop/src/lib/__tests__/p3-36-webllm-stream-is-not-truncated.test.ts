// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FINISH.md P3-36 — the on-device reply arrives whole.
//
// FOUND BY DRIVING IT, NOT BY READING IT. With the model id repaired, the demo
// export was served, "Load AI Model" clicked, the ~370 MB Qwen3-0.6B download
// completed (badge: LIVE AI DEMO) and one question asked:
//
//     In one sentence, what is the capital of France?
//
// The reply chip said `Qwen3-0.6B-q4f16_1-MLC` and `56 tokens`. The rendered
// answer was:
//
//     The capital of France is
//
// — the whole point of the sentence missing. Seven characters, which is
// exactly the tail `streamChat` holds back in case a `<think` tag is split
// across chunks. The hold-back is correct; the ORDER was not. The model's last
// chunk carries `finish_reason` and no content, the `!delta` branch forwarded
// it straight through, and the flush ran after the loop — after the consumer
// had already seen the stream end. So every on-device reply lost its last
// seven characters and a short one lost its entire answer.
//
// Nothing had ever executed this path: until P3-36 the model id named a model
// that does not exist, so `CreateMLCEngine` always threw and the fallback
// script answered instead.
//
// The engine is faked at the PACKAGE boundary (`@mlc-ai/web-llm`) rather than
// by exporting a seam from demo-webllm, so the real init path, the real
// <think> state machine and the real yield order are all under test.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const emitted = vi.hoisted(() => ({ chunks: [] as unknown[] }));

vi.mock('@mlc-ai/web-llm', () => ({
  CreateMLCEngine: async () => ({
    chat: {
      completions: {
        create: async () => ({
          async *[Symbol.asyncIterator]() {
            for (const c of emitted.chunks) yield c;
          },
        }),
      },
    },
  }),
}));

import { initWebLLM, streamChat, getWebLLMStatus } from '../demo-webllm';

/** One OpenAI-shaped content chunk. */
const say = (content: string) => ({
  id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm',
  choices: [{ index: 0, delta: { content }, finish_reason: null }],
});

/** The stream-ending chunk: a finish_reason and no content, as the real one is. */
const stop = () => ({
  id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm',
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
});

/** Everything a consumer would render, in the order it was yielded. */
async function collect(): Promise<{ text: string; endedBeforeTail: boolean }> {
  let text = '';
  let seenFinish = false;
  let endedBeforeTail = false;
  for await (const chunk of streamChat([{ role: 'user', content: 'q' }])) {
    const c = chunk as { choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }> };
    const content = c.choices?.[0]?.delta?.content;
    if (content) {
      // A consumer stops rendering once the stream has finished. Content that
      // arrives after the finish chunk is content the user never sees.
      if (seenFinish) endedBeforeTail = true;
      text += content;
    }
    if (c.choices?.[0]?.finish_reason) seenFinish = true;
  }
  return { text, endedBeforeTail };
}

describe('P3-36 — a streamed on-device reply is not truncated', () => {
  beforeEach(async () => {
    // isWebGPUSupported() gates init; jsdom has no WebGPU.
    Object.defineProperty(globalThis.navigator, 'gpu', { value: {}, configurable: true });
    await initWebLLM();
    expect(getWebLLMStatus().status, 'the fake engine did not come up').toBe('ready');
  });

  it('delivers the last characters BEFORE the stream ends', async () => {
    // The measured case: a /no_think reasoning block, then a short answer whose
    // tail is inside the 7-character hold-back.
    emitted.chunks = [
      say('<think>\n\n</think>\n\n'),
      say('The capital of France is'),
      say(' Paris.'),
      stop(),
    ];

    const { text, endedBeforeTail } = await collect();

    expect(
      endedBeforeTail,
      'the tail was yielded AFTER finish_reason — a consumer has already ' +
      'stopped rendering by then, which is how " Paris." was lost',
    ).toBe(false);
    // Trimmed: the blank line the model emits after `</think>` is real output
    // and is the renderer's business, not this contract's.
    expect(
      text.trim(),
      'the on-device reply lost its ending — this is the measured defect',
    ).toBe('The capital of France is Paris.');
  });

  it('still strips the reasoning block it is there to strip', async () => {
    emitted.chunks = [
      say('<think>the model narrating itself</think>'),
      say('Answer: 42.'),
      stop(),
    ];
    const { text } = await collect();
    expect(text).toBe('Answer: 42.');
    expect(text).not.toContain('narrating');
  });

  it('handles a <think tag split across chunks, which is why the tail exists', async () => {
    emitted.chunks = [say('hello <thi'), say('nk>hidden</think> world'), stop()];
    const { text } = await collect();
    expect(text, 'a split tag leaked into the visible answer').toBe('hello  world');
  });
});
