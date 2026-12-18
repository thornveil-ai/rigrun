// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2802 and P3-1851 -- THE TWO HALVES OF THE SAME CARD.
 *
 * P3-2802: the "Installed models" row ran `(chatModelCount ?? 0) > 0`, which
 * turns "nobody counted" into "the count is zero". In browser mode the
 * `isElectron()` branch that fetches the model list never runs, so the row
 * rendered an em dash -- correctly saying it does not know -- and then offered
 * a remedy for a fault nothing had established. That is exactly what P3-79
 * fixed one row below it.
 *
 * P3-1851: three hints on this card were ERRANDS -- "Pull a model from the
 * Models tab", "Pull nomic-embed-text from the Models tab", "Add an API key in
 * Routing settings". `StatusRow.offers` existed (P0-1644 built it for the
 * Ollama row) and these three had no tokens, so the card told the reader to go
 * somewhere instead of giving them the button. Only the Ollama sentence named
 * a ledger dependency, which is why `homework-gate`'s RULE 0b saw one of four.
 *
 * WHAT THIS FILE CANNOT PROVE, said rather than implied: `ChatErrorOffers`
 * renders nothing when there is no preload bridge, and two of the nine offers
 * need one. These cases therefore assert the row's OWN text -- the fact and
 * the absence of an errand -- plus, on the bridged case, that the button
 * appears. A browser has no buttons to check and that is the product's rule,
 * not a gap in the test.
 */

import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { SystemStatusCard } from '../system-status-card';

vi.mock('@/stores/modelStore', () => ({
  useModelStore: (selector: (s: { cloudConfigured: boolean }) => unknown) =>
    selector({ cloudConfigured: false }),
}));

const HEALTH = { status: 'ok', version: '1.0.4', ollamaStatus: 'connected' };

/** A bridge with no `listModels`: the count is never measured. */
function installUnmeasuredBridge(): void {
  (window as unknown as { rigrun?: unknown }).rigrun = {
    backend: { getHealth: async () => HEALTH },
    setup: {},
  };
}

/** A bridge that answers the model list, and answers it EMPTY. */
function installEmptyListBridge(): void {
  (window as unknown as { rigrun?: unknown }).rigrun = {
    backend: { getHealth: async () => HEALTH },
    setup: { listModels: async () => [] },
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

async function rowText(label: RegExp): Promise<string> {
  const el = await screen.findByText(label);
  return el.parentElement?.textContent ?? '';
}

describe('P3-2802 an unmeasured row offers no remedy', () => {
  it('says nothing about installed models when nothing counted them', async () => {
    installUnmeasuredBridge();
    render(<SystemStatusCard />);

    await waitFor(async () => {
      const text = await rowText(/^Installed models$/i);
      expect(text, 'the row must still say it does not know').toContain('—');
      expect(
        /installed/i.test(text.replace(/^Installed models/i, '')),
        `an unmeasured row asserted a fault about installed models: ${text}`,
      ).toBe(false);
    });

    // And the repair button is not offered either: a control is a claim that
    // pressing it would help.
    expect(screen.queryByRole('button', { name: /download a model/i })).toBeNull();
  });

  it('states the fact and offers the button when the count really is zero', async () => {
    installEmptyListBridge();
    render(<SystemStatusCard />);

    await waitFor(async () => {
      const text = await rowText(/^Installed models$/i);
      expect(text).toMatch(/no chat models are installed/i);
    });

    // P3-1851. The sentence used to end in "from the Models tab"; the tab is a
    // button now.
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /download a model/i }),
        'the fact is stated and the repair is beside it',
      ).toBeTruthy();
    });
  });
});

describe('P3-1851 the card names no tab a reader has to go and find', () => {
  it('no hint on this card sends the reader to another tab', async () => {
    installEmptyListBridge();
    render(<SystemStatusCard />);

    // Wait for the card to settle on a real reading before judging its copy.
    await screen.findByText(/no chat models are installed/i);

    const card = screen.getByLabelText(/system status/i);
    const text = card.textContent ?? '';
    // The word "tab" appears in none of the card's own sentences. Written as a
    // whole-word match so a label like "Models" is not an offender.
    expect(
      /\btabs?\b/i.test(text),
      `a hint on this card is still an errand naming a tab: ${text}`,
    ).toBe(false);
  });

  it('the cloud row offers the key field rather than naming Routing settings', async () => {
    installEmptyListBridge();
    render(<SystemStatusCard />);

    await waitFor(async () => {
      const text = await rowText(/^Cloud \(OpenRouter\)$/i);
      expect(text).toMatch(/no cloud provider key is configured/i);
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /api key/i })).toBeTruthy();
    });
  });
});
