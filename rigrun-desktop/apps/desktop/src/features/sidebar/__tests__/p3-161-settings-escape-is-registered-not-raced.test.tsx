// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-161 — Settings' Escape works because it is registered, not
 * because of the order two listeners happened to be added in.
 *
 * WHAT WAS THERE. A bare `window` keydown listener with `stopPropagation` and
 * no top-layer gate. It closed Settings on any Escape from anywhere, whether
 * or not Settings was the dialog on top, and it behaved correctly only
 * because `settings-connectors-tab.tsx` registers its overlay's Escape in the
 * CAPTURE phase, which runs first and stops the event.
 *
 * WHY THAT IS A DEFECT AND NOT A STYLE NOTE. Nothing FAILS when the ordering
 * changes. A future capture-phase listener anywhere, or a React version that
 * reorders effects, silently either kills Escape in Settings or closes
 * Settings out from under a dialog stacked on top of it — and no test in the
 * tree could see either. 31E left it deliberately, as Wave-30-era work
 * carrying its own comment, and named the migration once `use-modal-layer`
 * existed. It exists.
 *
 * WHAT THIS PINS. The two properties the registry gives that a raw listener
 * cannot: Escape closes Settings when Settings is the top layer, and Escape
 * does NOT close Settings when something is stacked above it. The second is
 * the one that used to depend on a stranger's listener running first, and it
 * is the assertion that fails if this is reverted.
 *
 * WHAT IT CANNOT SEE: jsdom dispatches events; it does not arbitrate between
 * a real browser's default Escape handling and ours. `use-modal-layer`'s own
 * header records what that cost in P3-148 — a `preventDefault` on Escape
 * cancels the browser's own dialog close request — and this file does not
 * re-measure it.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getFileApiBase: () => 'http://127.0.0.1:8787/api/v1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:8787',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P3-161: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { SettingsDialog } from '@/features/sidebar/settings-dialog';
import { pushModalLayer, popModalLayer, __resetModalLayersForTest } from '@/hooks/use-modal-layer';

beforeEach(() => {
  __resetModalLayersForTest();
  document.body.replaceChildren();
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (q: string) => ({
      matches: false, media: q, onchange: null,
      addListener: () => {}, removeListener: () => {},
      addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

afterEach(() => {
  cleanup();
  __resetModalLayersForTest();
  vi.clearAllMocks();
});

describe('P3-161 — Settings Escape goes through the modal layer', () => {
  it('closes Settings when Settings is the dialog on top', () => {
    const onClose = vi.fn();
    render(<SettingsDialog isOpen onClose={onClose} initialTab="general" />);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does NOT close Settings while another layer is stacked above it', () => {
    const onClose = vi.fn();
    render(<SettingsDialog isOpen onClose={onClose} initialTab="general" />);

    // What "Browse connectors" does: a second dialog opens over this one and
    // pushes its own layer. Before this row, Settings' window listener fired
    // for that Escape too, and was only saved by the overlay's capture-phase
    // handler happening to run first and stop the event.
    const above = pushModalLayer();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(
      onClose,
      'Escape closed Settings while a dialog was stacked on top of it; the key belongs to the topmost layer',
    ).not.toHaveBeenCalled();

    // And it comes back when the layer above closes.
    popModalLayer(above);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does nothing while Settings is closed', () => {
    const onClose = vi.fn();
    render(<SettingsDialog isOpen={false} onClose={onClose} initialTab="general" />);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('leaves every other key alone', () => {
    const onClose = vi.fn();
    render(<SettingsDialog isOpen onClose={onClose} initialTab="general" />);

    for (const key of ['Enter', 'Tab', 'a', 'ArrowDown']) {
      fireEvent.keyDown(document, { key });
    }
    expect(onClose).not.toHaveBeenCalled();
  });
});
