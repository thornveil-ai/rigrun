// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * P3-49: Ctrl+K with the palette already open must not strand focus behind it.
 *
 * Same root cause as P0-91 and P3-148: window-level handlers with no modal
 * awareness. Two of them owned Ctrl+K, neither called stopPropagation, so both
 * always ran — and on the second press the palette's focus effect no longer
 * re-ran while the sidebar search focused unconditionally, putting the caret in
 * a field underneath the backdrop.
 *
 * This drives the real components and dispatches real key events.
 */

import React, { useState } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

const apiFetchMock = vi.fn().mockResolvedValue({ results: [] });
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

import { ConversationSearch } from '../ConversationSearch';
import { CommandPalette } from '@/features/sidebar/command-palette';
import { useKeyboardNavigation } from '@/features/sidebar/use-keyboard-navigation';
import { __resetModalLayersForTest } from '@/hooks/use-modal-layer';

beforeEach(() => {
  apiFetchMock.mockClear();
  __resetModalLayersForTest();
});
afterEach(() => cleanup());

/** The real arrangement from sidebar.tsx: search field + palette + global nav. */
function SidebarHarness() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [opens, setOpens] = useState(0);

  useKeyboardNavigation({
    totalItems: 0,
    conversationIds: [],
    onOpenCommandPalette: () => {
      setOpens((n) => n + 1);
      setPaletteOpen(true);
    },
    onDelete: () => {},
    onTogglePin: () => {},
  });

  return (
    <div>
      <span data-testid="opens">{opens}</span>
      <ConversationSearch onSelect={() => {}} placeholder="Search conversations..." />
      <CommandPalette
        isOpen={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onSelect={() => {}}
      />
    </div>
  );
}

/**
 * The two search fields, in DOM order: the sidebar box, then the palette when
 * it is open.
 *
 * This used to select on `placeholder="Search conversations..."` under a
 * comment reading "Both fields carry the same placeholder, so identify them
 * positionally". FINISH.md P4-27 is that sentence: two distinct controls
 * announcing themselves identically, which made a placeholder query bind
 * either one. The palette now reads "Find a conversation..." and the sidebar
 * box keeps its own text, so a placeholder query here would silently return
 * ONE element and the positional indexing below would read the wrong field
 * without failing.
 *
 * Selecting on the ROLE both fields declare keeps the positional argument
 * intact and no longer depends on two strings staying equal — which was the
 * defect.
 */
function inputs() {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input[role="combobox"]'));
}

function pressCtrlK() {
  fireEvent.keyDown(document.body, {
    key: 'k',
    code: 'KeyK',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
}

/** Run pending rAF callbacks — the palette focuses its input inside one. */
async function flushFrames() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    await Promise.resolve();
  });
}

describe('P3-49: Ctrl+K focus ownership', () => {
  it('first Ctrl+K opens the palette and focus lands in the palette input', async () => {
    render(<SidebarHarness />);
    const sidebarInput = inputs()[0];
    expect(inputs()).toHaveLength(1);

    await act(async () => {
      pressCtrlK();
    });
    await flushFrames();

    const paletteInput = inputs().find((el) => el !== sidebarInput)!;
    expect(paletteInput).toBeDefined();
    expect(document.activeElement).toBe(paletteInput);
  });

  it('second Ctrl+K does not move focus out of the open palette', async () => {
    render(<SidebarHarness />);
    const sidebarInput = inputs()[0];

    await act(async () => {
      pressCtrlK();
    });
    await flushFrames();

    const paletteInput = inputs().find((el) => el !== sidebarInput)!;
    expect(document.activeElement).toBe(paletteInput);

    // Press it again while the palette is open.
    await act(async () => {
      pressCtrlK();
    });
    await flushFrames();

    // Focus did NOT fall through to the sidebar field under the backdrop.
    expect(document.activeElement).not.toBe(sidebarInput);
    expect(document.activeElement).toBe(paletteInput);

    // And typing goes where the user can see it.
    await act(async () => {
      fireEvent.change(document.activeElement as HTMLInputElement, {
        target: { value: 'hello' },
      });
    });
    expect((paletteInput as HTMLInputElement).value).toBe('hello');
    expect((sidebarInput as HTMLInputElement).value).toBe('');
  });

  it('Ctrl+K has exactly one owner: it does not re-trigger while the palette is open', async () => {
    render(<SidebarHarness />);

    await act(async () => {
      pressCtrlK();
    });
    await flushFrames();
    expect(screen.getByTestId('opens').textContent).toBe('1');

    await act(async () => {
      pressCtrlK();
    });
    await flushFrames();

    // The global nav handler stood down because a modal is open.
    expect(screen.getByTestId('opens').textContent).toBe('1');
  });
});
