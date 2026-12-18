// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-1833 / P3-2882 — THE CODE MODE PANEL CONTRADICTS ITSELF WHILE A
// PLAN IS BEING GENERATED.
//
// `loading` leads `state` by a full planning round trip: the submit is in
// flight before the server's answer moves the plan state machine to Planning.
// The panel has THREE readers of that fact and only two of them were taught:
//
//   line 249  spinner      `(state === 'Planning' || loading)`   taught
//   line 213  idle hint    `state === 'Idle' && !loading`        taught
//   line 139  status badge `STATE_COLORS[state]`                 NOT taught
//
// So for the whole planning budget the badge asserted the plan state while the
// spinner sixty pixels below asserted the opposite. P3-1015..1017 counted five
// simultaneous statements of one state in this 380 px panel; this was a sixth,
// created by the fix for the fifth. (P0-1650 has since changed the Idle label
// from "Ready" to "No plan running" — which makes the contradiction quieter and
// not less wrong: a plan IS running.)
//
// The rule the row states: when a row teaches one reader that a signal lags,
// every other reader of that signal is in its blast radius.
//
// The second and third cases are the mutation guards. Without them "always show
// Planning" and "delete the badge" both pass.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';

vi.mock('@/lib/use-translation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { CodeModePanel } from '../code-mode-panel';
import { useCodeModeStore } from '@/stores/codeModeStore';

afterEach(() => {
  cleanup();
  useCodeModeStore.getState().reset();
});

describe('P3-1833 the badge and the spinner tell one story', () => {
  beforeEach(() => {
    useCodeModeStore.getState().reset();
  });

  it('does not claim no plan is running while it is generating one', () => {
    // The exact window the row describes: the submit is in flight, the server
    // has not yet answered, so the store still holds the PREVIOUS plan state.
    useCodeModeStore.setState({ state: 'Idle', active: true, summary: '', loading: true });

    render(<CodeModePanel />);

    // The spinner is the reader that was already taught.
    expect(screen.getByText('Generating plan...')).toBeInTheDocument();
    // The badge is the reader that was not.
    expect(screen.queryByText('No plan running')).not.toBeInTheDocument();
    expect(screen.getByText('Planning...')).toBeInTheDocument();
  });

  it('still says no plan is running when nothing is in flight', () => {
    useCodeModeStore.setState({ state: 'Idle', active: true, summary: '', loading: false });

    render(<CodeModePanel />);

    expect(screen.getByText('No plan running')).toBeInTheDocument();
    expect(screen.queryByText('Planning...')).not.toBeInTheDocument();
  });

  it('does not overwrite a state that is already past planning', () => {
    // `loading` is also true during Approve and Pause. Mapping every in-flight
    // call to "Planning" would be the same defect pointed the other way.
    useCodeModeStore.setState({ state: 'Executing', active: true, summary: '', loading: true });

    render(<CodeModePanel />);

    expect(screen.getByText('Executing')).toBeInTheDocument();
    expect(screen.queryByText('Planning...')).not.toBeInTheDocument();
  });
});
