// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-229 -- the command palette's debounced search write.
//
// HOW THIS WAS FOUND, because it matters more than the fix
// --------------------------------------------------------
// This did not arrive as a bug report. It arrived as a FLAKY TEST:
// p3-49-command-palette-focus.test.tsx went red exactly once in a full-suite
// run under 3x CPU oversubscription, with
//
//   TypeError: Cannot read properties of undefined (reading 'length')
//    at CommandPalette2 features/sidebar/command-palette.tsx:260:36
//
// and passed on every quiet run. The trained response to that is "run it
// again", and running it again is green, and the finding is gone.
//
// It is not a flaky test. It is a deterministic crash behind a timing veil:
//
//   * `performSearch` is fired from a 200ms debounce and NOTHING awaits it.
//     Whether the write lands while the palette is mounted is decided by the
//     scheduler, which is what CPU load changes.
//   * When it did land, it ran `setResults(data.items)` -- straight from the
//     response body, unvalidated. p3-49's mock resolves `{ results: [] }`; the
//     palette reads `items`. So `results` became `undefined` and the next
//     render threw on `results.length`.
//
// That is a white screen in the product. Any body without `items` does it: an
// RFC-7807 error envelope, a shape change, a captive-portal's own JSON. The
// suite could only see it when the machine was slow enough for the write to
// beat the end of the test.
//
// The two cases below are that same scheduling made deterministic. Waiting the
// debounce out is not a sleep papering over a race -- the race WAS whether the
// wait happened, and these tests make it always happen so the assertion is
// about what the write carried, not about when it arrived.
// ---------------------------------------------------------------------------

import React, { useState } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, fireEvent, act, cleanup, screen } from '@testing-library/react';

const apiFetchMock = vi.fn();
// FINISH.md P0-218. Spread the real module, then override only the network.
//
// This mock used to hand-list the exports it wanted. When P3-318 joined
// `rolling_alias`, the code under test began calling `setRollingAliasHealth` --
// absent from all 71 hand-lists -- and vitest raised an UNHANDLED REJECTION
// instead of a failure, so a file could throw five times and still report PASS.
// importOriginal makes that drift impossible rather than merely detectable:
// every export that is not deliberately replaced below is the real one.
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrlAsync: async () => 'http://127.0.0.1:8080',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { CommandPalette } from '@/features/sidebar/command-palette';

/** URLs that reached the global `fetch`. Must stay empty -- a live backend may
 *  be listening on :8787 and no test here is allowed to touch it. */
let escaped: string[] = [];

beforeEach(() => {
  apiFetchMock.mockReset();
  escaped = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      escaped.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      throw new Error(`no request may leave this test (attempted ${String(input)})`);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function OpenPalette() {
  const [open] = useState(true);
  return <CommandPalette isOpen={open} onClose={() => {}} onSelect={() => {}} />;
}

function paletteInput(): HTMLInputElement {
  // Selected by role rather than by placeholder text. FINISH.md P4-27: the
  // palette and the sidebar box carried the identical placeholder, so this
  // query would bind whichever happened to be in the DOM — the row's own
  // "tests targeting one can silently bind the other". Only the palette is
  // mounted in this file, and the role is what it is.
  return document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
}

/** Type, then let the 200ms debounce fire and its response settle. */
async function typeAndSettle(value: string) {
  await act(async () => {
    fireEvent.change(paletteInput(), { target: { value } });
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, DEBOUNCE_WAIT_MS));
  });
}

/** The component's debounce is 200ms; 250 is past it, not a margin for load. */
const DEBOUNCE_WAIT_MS = 250;

describe('P3-229: the palette survives a search response it did not expect', () => {
  it('does not crash when the body has no `items` array', async () => {
    // The exact body p3-49's mock returns, and the exact reason it crashed.
    apiFetchMock.mockResolvedValue({ results: [] });

    render(<OpenPalette />);
    await typeAndSettle('hello');

    // Before the fix this threw inside render at `results.length`, so there
    // was no input left to find.
    expect(paletteInput()).toBeTruthy();
    expect(paletteInput().getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByText('No conversations found')).toBeTruthy();
  });

  it('does not crash when the body is an error envelope', async () => {
    apiFetchMock.mockResolvedValue({ type: 'about:blank', title: 'Bad Request', status: 400 });

    render(<OpenPalette />);
    await typeAndSettle('hello');

    expect(paletteInput()).toBeTruthy();
  });

  it('renders the results when the body IS the shape the API promises', async () => {
    apiFetchMock.mockResolvedValue({
      items: [
        { id: 'conv_a', title: 'Pier survey', preview: 'sixteen feet' },
        { id: 'conv_b', title: 'Loading plan', preview: 'berth two' },
      ],
    });

    render(<OpenPalette />);
    await typeAndSettle('pier');

    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(paletteInput().getAttribute('aria-expanded')).toBe('true');
  });

  it('a slow answer to an abandoned query does not overwrite the current one', async () => {
    // The second half of the same defect: the debounced call was fired and
    // forgotten, so whichever response came back LAST won -- not whichever
    // query the user is actually looking at.
    let releaseStale: (v: unknown) => void = () => {};
    const stale = new Promise((r) => { releaseStale = r; });

    apiFetchMock.mockImplementationOnce(async () => {
      await stale;
      return { items: [{ id: 'conv_stale', title: 'STALE', preview: 'old query' }] };
    });
    apiFetchMock.mockImplementationOnce(async () => ({
      items: [{ id: 'conv_fresh', title: 'FRESH', preview: 'new query' }],
    }));

    render(<OpenPalette />);
    await typeAndSettle('pie');   // fires request 1, which hangs
    await typeAndSettle('pier');  // fires request 2, which answers

    expect(screen.getByText('FRESH')).toBeTruthy();

    // Now let the abandoned request finish. It must be ignored.
    await act(async () => {
      releaseStale(null);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(screen.getByText('FRESH')).toBeTruthy();
    expect(screen.queryByText('STALE')).toBeNull();
  });

  it('never lets a request reach a real backend', () => {
    expect(escaped).toEqual([]);
  });
});
