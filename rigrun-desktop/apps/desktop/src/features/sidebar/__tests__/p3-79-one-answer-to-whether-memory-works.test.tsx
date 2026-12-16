// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-79 -- THREE COMPONENTS DISAGREED ABOUT WHETHER MEMORY WORKS.
 *
 * Two of the three are closed. `memory_status` is now reported by the server,
 * survives the main process's health sanitiser and is read by
 * `use-backend-status` (P3-22 / P3-47); the chat banner stopped calling the
 * :8096 alias a memory indicator (P0-558).
 *
 * THIS CARD WAS THE THIRD, and it answered by a different method entirely:
 * `models.some(m => /embed/i.test(m))` over the Ollama model list -- a guess
 * from a NAME, not a report from the subsystem. Two consequences, and the
 * second is the one that makes it a defect rather than a duplication:
 *
 *   1. The list is fetched inside `if (isElectron() && …listModels)`. In
 *      browser mode that branch never runs, `hasEmbedding` stays at its
 *      initial `false`, and the row reads "Not installed" -- a claim about a
 *      machine nothing asked. The row directly above it already handles this
 *      correctly: `chatModelCount` is `number | null` and renders an em dash
 *      when it is null. Memory was the only row that turned "not measured"
 *      into "not there".
 *   2. It offered a REMEDY for that invented fault. `memoryHint` tells the
 *      reader to go and install something, on a question that was never put.
 *
 * The fix is not to null-guard the guess: it is to stop guessing. The server
 * already answers this question in the same /health response this card is
 * holding, so the card reads that -- which is what collapses the third answer
 * into the first, and is the row's acceptance in its own words.
 *
 * SAFETY: `fetch` records and throws, so nothing here can reach a real
 * backend. The health payload is injected through the IPC bridge, which is the
 * transport the shipping app actually uses.
 */

import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { SystemStatusCard } from '../system-status-card';

vi.mock('@/stores/modelStore', () => ({
  useModelStore: (selector: (s: { cloudConfigured: boolean }) => unknown) =>
    selector({ cloudConfigured: false }),
}));

function installBridge(health: Record<string, unknown>): void {
  (window as unknown as { rigrun?: unknown }).rigrun = {
    backend: { getHealth: async () => health },
    setup: {}, // no listModels: the embedding guess cannot run
  };
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('no request may leave this test');
    }),
  );
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { rigrun?: unknown }).rigrun;
  vi.unstubAllGlobals();
});

/** The text of the Memory row, label included. */
async function memoryRowText(): Promise<string> {
  const label = await screen.findByText(/^Memory \(embeddings\)$/i);
  const row = label.parentElement!;
  return row.textContent ?? '';
}

describe('P3-79 the memory row reports what the server said', () => {
  it('does not say "Not installed" about a subsystem it never asked', async () => {
    // A backend older than P3-22 omits memory_status entirely. Nothing
    // measured; nothing may be claimed.
    installBridge({ status: 'ok', version: '1.0.4', ollamaStatus: 'connected' });
    render(<SystemStatusCard />);

    await waitFor(async () => {
      const text = await memoryRowText();
      expect(
        /not installed/i.test(text),
        `the memory row asserted "Not installed" with no measurement behind it: ${text}`,
      ).toBe(false);
      // And it says so, rather than going blank: "not reported" is a fact.
      expect(text).toMatch(/not reported/i);
    });
  });

  it('says memory is ready when the server reports it ok', async () => {
    installBridge({
      status: 'ok',
      version: '1.0.4',
      ollamaStatus: 'connected',
      memoryStatus: 'ok',
    });
    render(<SystemStatusCard />);

    await waitFor(async () => {
      expect(await memoryRowText()).toMatch(/ready/i);
    });
  });

  it('says memory is not installed when the server reports it not configured', async () => {
    installBridge({
      status: 'ok',
      version: '1.0.4',
      ollamaStatus: 'connected',
      memoryStatus: 'not_configured',
    });
    render(<SystemStatusCard />);

    await waitFor(async () => {
      expect(await memoryRowText()).toMatch(/not installed/i);
    });
  });
});
