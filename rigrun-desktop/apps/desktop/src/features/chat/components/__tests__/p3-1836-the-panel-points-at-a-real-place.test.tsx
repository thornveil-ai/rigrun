// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P3-1836 / P3-2898 — THE CODE MODE PANEL POINTED AT A BOX THAT IS NOT
 * BELOW IT, AND PRINTED ITS OWN TITLE TWICE.
 *
 * Measured: "Describe your coding task in the message box below and press Enter"
 * sat at top98 / x1201-1600; the composer sits at top589 / x469-1011 — 491 px
 * down and 190 px LEFT, in a different column, with nothing below the sentence
 * but 850 px of empty panel. P3-1017 already rewrote this sentence once for
 * pointing the wrong way ("above"); it then pointed the wrong way on the other
 * axis. In a three-column layout "below" is not a direction.
 *
 * P0-1080's intent is preserved exactly and is what the first case asserts: the
 * panel has no input of its own and NAMES the box that does take the task. What
 * changes is that it names it by NAME rather than by bearing.
 *
 * The second case is the duplicate title. `CodeModePanel` has exactly one render
 * site — content-panel.tsx — whose chrome already prints "Code Mode" 49 px above
 * the panel's own header. The icon and the status badge stay; only the repeated
 * word goes.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: vi.fn().mockResolvedValue({ state: 'Idle', active: true, summary: '' }),
    apiFetchRaw: vi.fn().mockResolvedValue(new Response(null, { status: 204 })),
  };
});

import { CodeModePanel } from '../code-mode-panel';
import { useCodeModeStore } from '@/stores/codeModeStore';
import en from '@/locales/en/chat.json';
import ar from '@/locales/ar/chat.json';

const KEY = 'codeMode.describeInComposer';

/** Words that assert a BEARING. None of them is true in a three-column layout. */
const BEARINGS = ['below', 'above', 'beneath', 'underneath', 'to the right', 'to the left'];

afterEach(() => {
  cleanup();
  useCodeModeStore.getState().reset();
});

describe('P3-1836 the panel points at a real place', () => {
  beforeEach(() => {
    useCodeModeStore.getState().reset();
  });

  it('names the box that takes the task without claiming a direction', () => {
    const s = en[KEY];
    expect(s, 'the sentence is gone entirely').toBeTruthy();
    for (const w of BEARINGS) {
      expect(s.toLowerCase(), `the sentence still claims a bearing: "${w}"`).not.toContain(w);
    }
    // P0-1080's requirement, unchanged: it must still NAME the box. The whole
    // finding there was that "get started" named none.
    expect(s.toLowerCase()).toContain('composer');
    // Arabic for "below" / "at the bottom".
    expect(ar[KEY]).not.toContain('بالأسفل');
  });

  it('renders no input of its own', () => {
    useCodeModeStore.setState({ active: true, state: 'Idle', loading: false, summary: '' });
    render(<CodeModePanel />);
    expect(document.querySelectorAll('textarea').length).toBe(0);
    expect(document.querySelectorAll('input').length).toBe(0);
  });

  it('does not print its own title, because the panel chrome already does', () => {
    useCodeModeStore.setState({ active: true, state: 'Idle', loading: false, summary: '' });
    render(<CodeModePanel />);
    // The chrome's title lives in content-panel and is unaffected; this only
    // proves the panel stopped repeating it.
    expect(screen.queryAllByText('Code Mode')).toHaveLength(0);
    // The header itself is still there -- the icon and the status badge.
    expect(screen.getByText('No plan running')).toBeInTheDocument();
  });
});
