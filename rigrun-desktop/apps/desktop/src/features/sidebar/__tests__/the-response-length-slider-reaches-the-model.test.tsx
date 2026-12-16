// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PARITY 8.10 -- the Response Length slider was a preference nothing read.
 *
 * It sat under a PreviewNote reading "Saved as a preference, but not yet wired
 * to the runtime". That banner was honest, and the situation it described was
 * this repository's usual one: BOTH halves were built and never joined.
 * go-server accepts `max_tokens`, range-checks it against MaxTokensLimit, and
 * `applyRequestGenerationOptions` copies it onto the backend's NumPredict --
 * a function whose own comment records that these parameters were once
 * "accepted on the wire, validated against their ranges, and then discarded",
 * and which has four live call sites. The desktop just never sent the field.
 *
 * TWO PROPERTIES, and the second is the one that makes fixing this safe:
 *
 *  1. A chosen cap survives the round trip from the control to the reader the
 *     send path uses. Writer and reader now share one key from one module,
 *     because a preference written under one spelling and read under another
 *     is how this became decoration in the first place.
 *
 *  2. NO CHOICE MEANS NO CAP. For as long as the slider did nothing, the
 *     product produced unbounded answers, and the control defaulted to 2,048
 *     while doing so. Wiring it up without changing that default would have
 *     turned a bug fix into a silent ceiling on every answer in the product --
 *     a regression delivered under the banner of a repair. So the default is
 *     No limit, and a stale off-stop value left by the old free-range slider
 *     reads as no choice rather than being snapped to the nearest stop: it is
 *     a number the product never once acted on.
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

import {
  CAP_MAX_TOKENS_KEY,
  MAX_TOKENS_NO_LIMIT,
  MAX_TOKENS_STOPS,
  readMaxTokens,
} from '@/lib/capability-prefs';

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});
beforeEach(() => {
  localStorage.clear();
});

describe('the response-length preference is read by the send path', () => {
  it('defaults to no cap, which is what the product did while this was inert', () => {
    expect(readMaxTokens()).toBe(MAX_TOKENS_NO_LIMIT);
  });

  it('returns a stop that was chosen', () => {
    localStorage.setItem(CAP_MAX_TOKENS_KEY, JSON.stringify(4096));
    expect(readMaxTokens()).toBe(4096);
  });

  // The old slider was a free 256..4096 range and wrote whatever it landed on,
  // during a period when the banner said it changed nothing. Honouring 3,328
  // now would apply a cap the user was told was inactive when they set it.
  it('treats a value the old free-range slider left behind as no choice', () => {
    localStorage.setItem(CAP_MAX_TOKENS_KEY, JSON.stringify(3328));
    expect(readMaxTokens()).toBe(MAX_TOKENS_NO_LIMIT);
  });

  it('survives a corrupt or non-numeric entry without throwing', () => {
    localStorage.setItem(CAP_MAX_TOKENS_KEY, 'not json');
    expect(readMaxTokens()).toBe(MAX_TOKENS_NO_LIMIT);
    localStorage.setItem(CAP_MAX_TOKENS_KEY, JSON.stringify('4096'));
    expect(readMaxTokens()).toBe(MAX_TOKENS_NO_LIMIT);
  });

  it('offers No limit as the first stop, so it is reachable from the control', () => {
    expect(MAX_TOKENS_STOPS[0]).toBe(MAX_TOKENS_NO_LIMIT);
    expect(MAX_TOKENS_STOPS.length).toBeGreaterThan(1);
  });
});

// ---------------------------------------------------------------------------
// The control end: what the tab writes is what the send path reads.
// ---------------------------------------------------------------------------

describe('the Response Length control writes what the send path reads', () => {
  async function renderTab() {
    const { SettingsCapabilitiesTab } = await import(
      '@/features/sidebar/settings-capabilities-tab'
    );
    render(<SettingsCapabilitiesTab />);
  }

  it('opens saying No limit rather than claiming a cap nothing set', async () => {
    await renderTab();
    expect(screen.getByTestId('max-tokens-value').textContent).toMatch(/no limit/i);
  });

  // The whole point of the row. Moving the control has to change what
  // readMaxTokens -- the function useStreamingChat calls on every send --
  // returns, or the control is decoration again with a different default.
  it('a move is visible to the reader the send path uses', async () => {
    await renderTab();
    const slider = screen.getByRole('slider', { name: /max response length/i });

    const targetIndex = MAX_TOKENS_STOPS.length - 1;
    fireEvent.change(slider, { target: { value: String(targetIndex) } });

    expect(
      readMaxTokens(),
      'the control moved and the function useStreamingChat calls on every send ' +
        'still reports the old value -- writer and reader are not on the same key',
    ).toBe(MAX_TOKENS_STOPS[targetIndex]);
    expect(screen.getByTestId('max-tokens-value').textContent).toContain(
      MAX_TOKENS_STOPS[targetIndex].toLocaleString(),
    );
  });

  // A range whose value is an index announces "4 of 5" to a screen reader --
  // a number that appears nowhere on screen. aria-valuetext is what makes the
  // stops legible, and it has to track the value rather than be set once.
  it('announces the token count, not the stop index', async () => {
    await renderTab();
    const slider = screen.getByRole('slider', { name: /max response length/i });
    expect(slider.getAttribute('aria-valuetext')).toMatch(/no limit/i);

    fireEvent.change(slider, { target: { value: '1' } });
    expect(slider.getAttribute('aria-valuetext')).toContain(
      MAX_TOKENS_STOPS[1].toLocaleString(),
    );
  });

  // The banner was accurate when it was written. Leaving it over a control
  // that now works is the same defect pointed the other way.
  it('no longer carries the Preview banner over this section', async () => {
    await renderTab();
    const value = screen.getByTestId('max-tokens-value');
    const section = value.closest('div[class*="flex-col"]')?.parentElement;
    expect(section?.textContent ?? '').not.toMatch(/not yet wired/i);
  });
});
