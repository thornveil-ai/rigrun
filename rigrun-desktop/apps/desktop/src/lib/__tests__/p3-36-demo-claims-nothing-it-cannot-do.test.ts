// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FINISH.md P3-36 / P3-42 — the published demo must not invent anything.
//
// Three separate fabrications shipped in the one build aimed at strangers, and
// each is pinned below:
//
//  1. SEVEN INVENTED CITATIONS. demo-data.ts carried a "**Sources:**" block of
//     seven numbered references with named publishers, titles and dates —
//     `U.S. Air Force, "Project Maven Update," Defense Innovation Unit, 2025.`
//     and six more — none of which exists, under a demo whose whole pitch is
//     honesty about what a local model can do. Two statistics ("80%", "35%
//     reduction") were attributed to two of them.
//
//  2. A SCRIPTED REPLY PRESENTED AS A MODEL'S ANSWER. With no model loaded the
//     demo served keyword-matched canned text under the model name
//     `gemma4:e4b`. Measured on a real export: asking "What is RigRun?"
//     returned a 700-word essay titled "Machine Learning — A Quick Overview",
//     because matchResponse substring-matches 'what is'. Answering the wrong
//     question is the normal case for that matcher, not an edge case.
//
//  3. A DEPLOYMENT THAT SKIPS ITS OWN BUILD SCRIPT. deploy-demo.yml ran
//     `npx next build` rather than `npm run build`, so spa-fallback.mjs never
//     ran and, in its own words, "every demo deep link, refresh, or gallery
//     hard-load dead-ends on a 404 page".
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../demo-mode', () => ({ DEMO_MODE: true }));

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
import { DEMO_CONVERSATIONS, matchResponse } from '../demo-data';

describe('P3-36 (1) — no fabricated citations ship in the demo', () => {
  const everything = DEMO_CONVERSATIONS.flatMap((c) => c.messages.map((m) => m.content)).join('\n');

  it('carries no invented source list', () => {
    expect(
      everything.includes('**Sources:**'),
      'a "Sources:" block is back in the demo data — real citations or none',
    ).toBe(false);

    // The seven exact fabrications, by name, so a revert is caught by identity.
    for (const invented of [
      'Project Maven Update',
      'AUKUS Pillar II: AI and Autonomy',
      'CBM+ Program Results FY2025',
      'AI Cyber Challenge Finals Results',
      'Replicator Initiative Progress Report',
      'AI-Enabled C-UAS Systems',
      'JADC2 Implementation Plan Update',
    ]) {
      expect(everything.includes(invented), `fabricated citation is back: ${invented}`).toBe(false);
    }
  });

  it('carries no citation markers pointing at documents that do not exist', () => {
    const markers = everything.match(/ \[[1-9]\]\./g) ?? [];
    expect(markers, `numbered citation markers are back: ${markers.join(' ')}`).toEqual([]);
  });

  it('does not restate the two statistics those citations carried', () => {
    expect(everything).not.toContain('reducing analyst workload by up to 80%');
    expect(everything).not.toContain('35% reduction in unplanned downtime');
  });
});

describe('P3-36 (2) — a scripted reply says it is a scripted reply', () => {
  installDemoFetchInterceptor();

  /**
   * Sends one chat turn through the interceptor and returns BOTH the raw SSE
   * body and the reassembled reply.
   *
   * Reassembly is not a convenience. `tokenize` emits one chunk per word with
   * the leading space attached, so "Scripted sample" is never a substring of
   * the wire body — it is two `data:` lines. The first draft of this test
   * asserted on the raw text and reported the label missing when it was
   * present in every chunk. That is the exit-2 shape: the harness could not
   * see the subject, and said the subject was wrong.
   */
  async function send(text: string): Promise<{ raw: string; content: string }> {
    const res = await window.fetch('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: text }] }),
    });
    expect(res.status).toBe(200);
    const raw = await res.text();

    let content = '';
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
      try {
        content += JSON.parse(line.slice(6))?.choices?.[0]?.delta?.content ?? '';
      } catch {
        // Not a completion chunk (artifact/thinking events carry their own
        // shapes). Skipped rather than guessed at.
      }
    }
    expect(content.length, 'no assistant content came back at all').toBeGreaterThan(0);
    return { raw, content };
  }

  it('labels the reply as scripted, in the message body', async () => {
    const { content } = await send('What is RigRun?');
    expect(
      content.includes('Scripted sample'),
      'the demo served a canned reply with nothing saying it was written in advance',
    ).toBe(true);
    expect(content).toMatch(/may not address what/);
    // It is the FIRST thing in the reply, not a footnote under 700 words.
    expect(content.indexOf('Scripted sample')).toBeLessThan(40);
  });

  it('does not attribute scripted text to a model', async () => {
    const { raw } = await send('What is RigRun?');
    expect(
      raw.includes('gemma4:e4b'),
      'a scripted reply is still claiming a model produced it',
    ).toBe(false);
    expect(raw).toContain('scripted-sample (no model loaded)');
  });

  it('is the case that the matcher really does answer the wrong question', () => {
    // Not a defect being asserted — the PREMISE of the label above. If the
    // matcher ever became accurate, the label would be over-cautious rather
    // than load-bearing, and this test says so out loud.
    const matched = matchResponse('What is RigRun?');
    expect(matched.response).toContain('Machine Learning');
  });
});

describe('P3-36 (3) — the demo deployment runs the demo build script', () => {
  it('uses npm run build so spa-fallback.mjs runs', () => {
    const wf = readFileSync(resolve(process.cwd(), '../.github/workflows/deploy-demo.yml'), 'utf8');
    expect(wf.length, 'could not read deploy-demo.yml — this test cannot check').toBeGreaterThan(100);

    expect(
      /- run:\s*npm run build\b/.test(wf),
      'deploy-demo.yml no longer runs `npm run build` — spa-fallback.mjs is ' +
      'skipped and every demo deep link, refresh and gallery hard-load 404s',
    ).toBe(true);
    expect(
      /- run:\s*npx next build/.test(wf),
      'deploy-demo.yml calls next build directly again, around its own build script',
    ).toBe(false);

    // And `build` is still the script that runs spa-fallback — the assumption
    // the assertion above depends on.
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
    expect(pkg.scripts.build).toContain('spa-fallback.mjs');
  });
});
