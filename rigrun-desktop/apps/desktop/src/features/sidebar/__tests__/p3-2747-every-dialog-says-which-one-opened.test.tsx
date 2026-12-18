// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-2747 — REFUTED, and the refutation is the useful part.
 *
 * The row says: "THE CONNECTORS OVERLAY IS A `role="dialog"` WITH NO
 * ACCESSIBLE NAME... the two dialogs read `aria-label: "Settings"` and
 * `aria-label: null`. A screen reader announces the second one as 'dialog'
 * and nothing else."
 *
 * The overlay has an accessible name and has had one since commit 2461d786,
 * long before that measurement. It is "Browse Connectors", supplied by
 * `aria-labelledby="connector-marketplace-title"` pointing at the `<h3>` in
 * the overlay's own header. The custom-connector dialog names itself the same
 * way ("Add Custom Connector").
 *
 * WHAT WENT WRONG IS THE INSTRUMENT, NOT THE MARKUP. The probe read
 * `el.getAttribute('aria-label')`, which really is `null` here — because
 * `aria-labelledby` WINS over `aria-label` in the accessible-name calculation
 * and is the form this dialog uses. A screen reader COMPUTES the name; it does
 * not read one attribute. Reporting `aria-label: null` as "no accessible name"
 * is the class this ledger has filed repeatedly: an instrument pointed at the
 * wrong subject reports confidently about it.
 *
 * So this file asserts the property the row cared about, through an instrument
 * that computes it. `getByRole('dialog', { name })` uses dom-accessibility-api,
 * which implements the accname algorithm — `aria-labelledby`, then
 * `aria-label`, then the rest — so it CANNOT pass for the reason the original
 * probe failed. The negative control proves that: strip the labelling and the
 * query stops finding the dialog.
 *
 * WHAT IT CANNOT SEE: jsdom is not a screen reader, and accname in a library
 * is not accname in NVDA. It covers the two dialogs in this file only; a sweep
 * of every `role="dialog"` in the app is a different job and is not claimed.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn(async () => ({})),
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getBackendUrlAsync: async () => 'http://127.0.0.1:8787',
    // P0-218 / mock-policy-gate: the two functions in lib/api.ts that call
    // fetch() are the cost of spreading the real module, so both are named.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P3-2747: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { SettingsConnectorsTab } from '@/features/sidebar/settings-connectors-tab';

beforeEach(() => {
  // Cleared at the START of the test, not the end. Every test here leaves an
  // overlay OPEN, and in that state testing-library's cleanup leaves its own
  // container in the document — the container the focus trap had made `inert`
  // and `aria-hidden` — so the next render lands beside a hidden sibling and
  // every query misses it. Doing this first is deterministic no matter which
  // cleanup hook runs in which order.
  //
  // Checked before writing it, because "a dialog leaves the tree hidden" would
  // be a real and serious defect: closing the overlay restores the siblings,
  // and so does unmounting the tree while the trap is active. Both were driven
  // in a scratch probe and both came back clean. Harness hygiene, not a
  // workaround for the product.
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
  vi.clearAllMocks();
});

function openOverlay(label: RegExp) {
  render(<SettingsConnectorsTab />);
  fireEvent.click(screen.getByRole('button', { name: label }));
}

/**
 * Close the overlay through its own control before the test ends.
 *
 * Not tidiness. Testing-library's automatic cleanup does NOT restore the tree
 * when a focus trap is live at teardown -- its container stays in the document
 * carrying the `inert` and `aria-hidden` the trap put on it, and the next
 * test's render lands beside that hidden sibling and finds nothing. Closing
 * the dialog the way a user does runs the trap's own restore, which was
 * verified to work: after a close, every body child is back to
 * `aria-hidden=null`.
 */
function closeOverlay(label: RegExp) {
  fireEvent.click(screen.getByRole('button', { name: label }));
  for (const child of Array.from(document.body.children)) {
    expect(
      child.getAttribute('aria-hidden'),
      'closing the overlay left a sibling hidden from assistive technology',
    ).toBeNull();
  }
}

describe('P3-2747 — a dialog says which one opened', () => {
  it('the connectors marketplace overlay has the accessible name "Browse Connectors"', () => {
    openOverlay(/browse connectors/i);

    // Computed, not read off one attribute. This is the query the row's own
    // finding would have failed.
    const dialog = screen.getByRole('dialog', { name: 'Browse Connectors' });
    expect(dialog).toBeInTheDocument();

    // And the mechanism, so the next reader knows why `aria-label` is null:
    expect(dialog.getAttribute('aria-label')).toBeNull();
    expect(dialog.getAttribute('aria-labelledby')).toBe('connector-marketplace-title');
    expect(document.getElementById('connector-marketplace-title')?.textContent?.trim()).toBe(
      'Browse Connectors',
    );

    closeOverlay(/close marketplace/i);
  });

  it('the custom-connector dialog names itself the same way', () => {
    openOverlay(/add custom/i);
    const dialog = screen.getByRole('dialog', { name: /custom connector/i });
    expect(dialog.getAttribute('aria-labelledby')).toBe('custom-connector-title');

    closeOverlay(/^cancel$/i);
  });

  it('negative control: the name really does come from the labelling', () => {
    openOverlay(/browse connectors/i);
    const dialog = screen.getByRole('dialog', { name: 'Browse Connectors' });

    dialog.removeAttribute('aria-labelledby');
    expect(
      screen.queryByRole('dialog', { name: 'Browse Connectors' }),
      'the query still found a named dialog after the labelling was removed, so it was never measuring the name',
    ).toBeNull();

    closeOverlay(/close marketplace/i);
  });
});
