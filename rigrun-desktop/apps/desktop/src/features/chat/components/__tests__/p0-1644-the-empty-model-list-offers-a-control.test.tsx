// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// P0-218's rule: spread the real module and override only the network, so an
// export nobody named is the real one rather than silently absent.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({}),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    apiErrorStatus: () => undefined,
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ModelSelector } from '../model-selector';
import { useModelStore } from '@/stores/modelStore';

/**
 * FINISH.md P0-1644 — "No local models found — check Ollama connection".
 *
 * Eight words with two defects in them, rendered whenever
 * `localModels.length === 0 && !loadingLocal`:
 *
 *   IT ASSERTED AN ABSENCE NOBODY HAD ESTABLISHED. Driven with no engine, the
 *   router was still `searching` and saying so in the message list behind this
 *   very dropdown, while the dropdown announced a finding.
 *
 *   IT HANDED THE READER AN ERRAND. "check Ollama connection" points at the one
 *   dependency RigRun installs, starts and pulls models for itself, and there
 *   was no control anywhere in the file — the owner's rule, 2026-09-11, is that
 *   RigRun does the setup.
 *
 * The gate half is pinned separately in
 * `scripts/__tests__/p0-1644-the-reader-is-not-the-one-who-operates-ollama.test.ts`.
 * THIS file pins the product, because a rule that fires and a screen that is
 * fixed are different claims and the gate cannot make the second one.
 */
describe('P0-1644 — an empty local list says what was measured and offers a control', () => {
  beforeEach(() => {
    cleanup();
    // The bridge, so the two offers that need the desktop shell are rendered.
    (window as unknown as Record<string, unknown>).rigrun = {
      // `fetchLocalModels` asks the bridge for `backend_mode` before it does
      // anything else, so a bridge with only `setup` on it produces an
      // unhandled rejection rather than a failure — P0-218's lesson in the
      // other direction. Stubbed here so the effect this component fires on
      // open completes quietly.
      preferences: { get: async () => null, set: async () => {}, delete: async () => {} },
      setup: {
        installOllama: async () => ({ success: true }),
        startOllama: async () => ({ ready: true }),
      },
    };
    useModelStore.setState({
      localModels: [],
      cloudModels: [],
      favoritedCloudModels: [],
      loadingLocal: false,
      loadingCloud: false,
      localError: null,
      servedModel: null,
    } as never);
  });

  function openTheDropdown() {
    render(<ModelSelector value="auto" onChange={() => {}} />);
    // The trigger is the only button rendered before the list opens.
    fireEvent.click(document.querySelector('button') as HTMLElement);
  }

  it('does not tell the reader to go and check Ollama', () => {
    useModelStore.setState({ localError: 'connection refused' } as never);
    openTheDropdown();

    const row = screen.getByTestId('model-selector-no-local');
    expect(row.textContent ?? '').not.toMatch(/check Ollama/i);
    // And it does not claim a finding it did not make.
    expect(row.textContent ?? '').not.toMatch(/No local models found/i);
  });

  it('offers install / start / connect when the service could not be reached', () => {
    useModelStore.setState({ localError: 'connection refused' } as never);
    openTheDropdown();

    // The offers component, not a second private row of buttons on this screen.
    expect(screen.getByTestId('chat-error-offers')).not.toBeNull();
    expect(screen.getByTestId('chat-error-offer-install-ollama')).not.toBeNull();
    expect(screen.getByTestId('chat-error-offer-start-ollama')).not.toBeNull();
    expect(screen.getByTestId('chat-error-offer-connect-server')).not.toBeNull();
  });

  it('separates "we could not ask" from "there are none"', () => {
    // localError null means `fetchLocalModels` SUCCEEDED and returned nothing.
    // That is a different fact with a different remedy, and the old copy gave
    // both the same sentence.
    useModelStore.setState({ localError: null } as never);
    openTheDropdown();

    const row = screen.getByTestId('model-selector-no-local');
    expect(row.textContent ?? '').toMatch(/installed yet/i);
    expect(screen.getByTestId('chat-error-offer-download-model')).not.toBeNull();
    expect(screen.queryByTestId('chat-error-offer-install-ollama')).toBeNull();
  });
});
