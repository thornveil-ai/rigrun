// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-140, the two halves that live in the renderer.
 *
 * 1. THE HEADER CLAIMED HARDWARE THAT IS NOT THERE. "96GB VRAM model
 *    management" was a fixed string three lines above the panel's own
 *    "0 / 16,384 MB" on a 16 GB box. Two figures on one screen that cannot
 *    both be right.
 *
 * 2. THE ARITHMETIC COULD NOT BE RECONCILED. "0 used / 16,384 total" sat
 *    beside "12,288 MB available" and the missing term — `reserved_vram_mb`,
 *    4,096 — was returned by the backend, typed in the store, and rendered
 *    nowhere. `modelpool.Pool.Status` computes free = total - used - reserved,
 *    so the reader was shown both ends of a subtraction with the middle term
 *    hidden. `internal/modelpool/p3_140_..._test.go` pins that identity on the
 *    server side; this pins that the number reaches the screen.
 *
 * The third half of the row — "the pool is structurally incapable of showing a
 * loaded model" — is a BACKEND property and is refuted there, not here.
 */

import React from 'react';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

import { EliteDashboard } from '../EliteDashboard';
import { ModelPoolPanel } from '../ModelPoolPanel';
import { useEliteStore } from '@/stores/eliteStore';

const SIXTEEN_GB = {
  total_vram_mb: 16384,
  used_vram_mb: 0,
  free_vram_mb: 12288,
  reserved_vram_mb: 4096,
  models: [],
};

beforeEach(() => {
  useEliteStore.setState({ vram: null, vramLoading: false, lastError: null });
});

afterEach(() => {
  cleanup();
  useEliteStore.setState({ vram: null, vramLoading: false, lastError: null });
});

describe('P3-140 — the header describes the machine it is running on', () => {
  it('never states a VRAM figure this build did not read', () => {
    useEliteStore.setState({ vram: SIXTEEN_GB });
    const { container } = render(<EliteDashboard />);
    // The specific fabricated number the row is about. Asserted as an absence
    // because that IS the property: the header is not allowed to name hardware
    // from a source other than the pool's own reading.
    expect(container.textContent).not.toContain('96GB');
    expect(container.textContent).not.toContain('96 GB');
  });

  it('states the VRAM the pool actually reported', () => {
    useEliteStore.setState({ vram: SIXTEEN_GB });
    const { container } = render(<EliteDashboard />);
    expect(container.textContent).toContain('16 GB');
  });

  it('says nothing about VRAM at all when the pool has not answered', () => {
    // `vram` is null both before the first fetch and when the backend answers
    // `enabled:false`. Inventing a figure for either is the defect P0-163
    // closed one layer down — a caller that wanted SOME number and got one.
    const { container } = render(<EliteDashboard />);
    expect(container.textContent).not.toMatch(/\d+\s?GB/);
    // The capability is still named; only the claim about the machine is gone.
    expect(container.textContent).toContain('fine-tuning');
  });
});

describe('P3-140 — the three VRAM numbers reconcile on screen', () => {
  it('renders the reserved figure that explains the gap', () => {
    useEliteStore.setState({ vram: SIXTEEN_GB });
    const { container } = render(<ModelPoolPanel />);
    const text = container.textContent ?? '';
    expect(text).toContain('0 / 16,384 MB');
    expect(text).toContain('12,288 MB available');
    // 16,384 - 0 - 4,096 = 12,288. Without this the reader has no way to get
    // from the first number to the second.
    expect(text).toContain('4,096');
  });

  it('does not print a reservation of nothing', () => {
    // An always-on "0 MB reserved" is the kind of permanent zero that teaches
    // people to stop reading the row it is in.
    useEliteStore.setState({
      vram: { ...SIXTEEN_GB, reserved_vram_mb: 0, free_vram_mb: 16384 },
    });
    const { container } = render(<ModelPoolPanel />);
    expect(container.textContent).not.toMatch(/reserved/i);
  });
});
