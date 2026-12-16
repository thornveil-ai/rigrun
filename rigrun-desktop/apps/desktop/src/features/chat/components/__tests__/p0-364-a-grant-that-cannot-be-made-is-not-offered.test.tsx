// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-364, and it is P0-92 arriving on a second path.
//
// Code Mode can now ask. Its question travels on the status poll rather than an
// SSE stream, and it is rendered by this same dialog — which is the whole point:
// two dialogs describing one permission is how the isolation fields went missing
// from one of them (P3-165).
//
// But "Always Allow" does not mean the same thing on every path, and the dialog
// is the last place that can tell the truth about it before a click. The button
// buys a standing grant scoped to a run; a question raised outside a run has no
// scope to give it, and Registry.GrantAlwaysAllow refuses one
// (ErrGrantSessionRequired). P0-92's finding was exactly this shape: two
// unexplained words that bought something other than what they said. So the
// backend states, per question, whether the grant can be made — and the dialog
// offers the button only when it can.
//
// `undefined` is NOT a refusal. The chat agentic loop says nothing on this field
// and has always been able to grant; treating silence as "no" would delete a
// working control on the path that has used it since P0-92.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup, fireEvent, waitFor } from '@testing-library/react';

if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

const apiFetchMock = vi.fn().mockResolvedValue({});
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrlAsync: async () => 'http://127.0.0.1:8080',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ToolApprovalDialog } from '../tool-approval-dialog';
import { useToolsStore } from '@/stores/toolsStore';

/** A Code Mode ask, exactly as GET /v1/code/mode publishes it. */
const CODE_MODE_ASK = {
  tool_call_id: 'codemode_9f2c',
  tool_name: 'Bash',
  tool_input: { command: 'go test ./...' },
  runs_code_on_host: true,
  isolation: 'none (runs directly on this machine)',
  risk_level: 'Critical',
  timeout_seconds: 52,
  call_description: 'run the test suite',
  always_allow_available: true,
};

beforeEach(() => {
  apiFetchMock.mockClear();
  apiFetchMock.mockResolvedValue({});
  act(() => {
    useToolsStore.setState({ pendingApproval: null, approvalFailure: null, availableTools: [] });
  });
});

afterEach(() => {
  cleanup();
  act(() => {
    useToolsStore.setState({ pendingApproval: null, approvalFailure: null });
  });
});

describe('P0-364: the Code Mode question renders, and offers only what it can deliver', () => {
  it('shows what the plan is asking for, and what approving it does to the machine', () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(CODE_MODE_ASK);
    });

    // The plan's own words for this call. Chat asks have no such line.
    expect(screen.getByTestId('tool-approval-call-description').textContent).toBe(
      'run the test suite',
    );

    // P0-352 is the adjacent row, and this is its one sentence: approving a
    // host execution while believing it is contained is the worst outcome this
    // prompt can produce, so the isolation block has to be on screen.
    const isolation = screen.getByTestId('tool-approval-isolation');
    expect(isolation.textContent).toContain('none (runs directly on this machine)');

    // And the command itself.
    expect(screen.getByTestId('tool-approval-parameters').textContent).toContain('go test ./...');
  });

  it('hides Always Allow when the backend says the grant cannot be made', () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore
        .getState()
        .requestApproval({ ...CODE_MODE_ASK, always_allow_available: false });
    });

    // Gone, and so is the paragraph explaining what it would have bought — an
    // explainer for an absent button is a promise about a permission this path
    // does not grant.
    expect(screen.queryByTestId('tool-approval-always-allow')).toBeNull();
    expect(screen.queryByTestId('tool-approval-always-allow-explainer')).toBeNull();

    // The decision itself is still available. Hiding the standing grant must
    // not hide the one-off answer.
    expect(screen.getByTestId('tool-approval-approve')).not.toBeNull();
    expect(screen.getByTestId('tool-approval-reject')).not.toBeNull();
  });

  it('offers Always Allow when the backend says it can be made', async () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(CODE_MODE_ASK);
    });

    expect(screen.getByTestId('tool-approval-always-allow')).not.toBeNull();
    expect(screen.getByTestId('tool-approval-always-allow-explainer')).not.toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByTestId('tool-approval-always-allow'));
    });
    // resolveApproval resolves the backend URL before it posts, so the call is
    // one microtask away rather than synchronous with the click.
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled());
    const body = JSON.parse(String(apiFetchMock.mock.calls[0][1].body));
    expect(body).toMatchObject({
      tool_call_id: 'codemode_9f2c',
      tool_name: 'Bash',
      approved: true,
      always_allow: true,
    });
  });

  it('still offers Always Allow when the question does not mention it', () => {
    // The chat agentic loop's `tool_pending_approval` event carries no such
    // field and never has. Silence is not a refusal: reading `undefined` as
    // "unavailable" would remove a control that has worked since P0-92.
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval({
        tool_call_id: 'call_0_0',
        tool_name: 'Write',
        tool_input: { file_path: '/tmp/x' },
      });
    });

    expect(screen.getByTestId('tool-approval-always-allow')).not.toBeNull();
    expect(screen.getByTestId('tool-approval-always-allow-explainer')).not.toBeNull();
  });

  it('counts down from the deadline the poll sent, not from a client-side copy', () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(CODE_MODE_ASK);
    });

    // 52, not 60. The Code Mode board recomputes the remaining window on every
    // poll precisely so a polled prompt cannot show a deadline that has already
    // passed — P3-93 by a slower route.
    expect(screen.getByTestId('tool-approval-countdown').textContent).toContain('52');
  });
});
