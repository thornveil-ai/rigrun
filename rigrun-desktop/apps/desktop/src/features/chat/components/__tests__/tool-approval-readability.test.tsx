// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-93 and P3-165.
//
// P3-93 measured, at 1500, 1200 and 1024 viewports and identical every time:
// `clientWidth 468, scrollWidth 1073` on the parameter block — 605px, 56% of
// the command, behind a 4px horizontal scrollbar, on a dialog that never
// widened. jsdom has no layout engine, so this file cannot re-measure those
// numbers; it asserts the two mechanisms that produce them instead. That is an
// honest limitation and it is stated rather than papered over: `whiteSpace`
// and `overflowWrap` are the properties that decide whether a 1073px string
// can be read in a 468px box, and `max-w-lg` is what fixed the box at 468.
//
// Everything else here is behaviour and is measured directly: the countdown,
// the expired state, and a refused resolution that used to be swallowed.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, cleanup, waitFor } from '@testing-library/react';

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

import { ToolApprovalDialog } from '../tool-approval-dialog';
import { useToolsStore } from '@/stores/toolsStore';

/** The captured example from the audit, in full. */
const LONG_COMMAND =
  'cd /d %USERPROFILE% && git clean -xfd && rmdir /s /q node_modules && ' +
  'rmdir /s /q .next && del /f /q package-lock.json && npm cache clean --force && ' +
  'npm install --no-audit --no-fund --prefer-offline --legacy-peer-deps';

const PENDING = {
  tool_call_id: 'call-1',
  tool_name: 'bash',
  tool_input: { command: LONG_COMMAND },
  runs_code_on_host: true,
  isolation: 'none',
  risk_level: 'Critical',
  timeout_seconds: 60,
};

beforeEach(() => {
  apiFetchMock.mockClear();
  apiFetchMock.mockResolvedValue({});
  act(() => {
    useToolsStore.setState({
      pendingApproval: null,
      approvalFailure: null,
      availableTools: [],
    });
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  act(() => {
    useToolsStore.setState({ pendingApproval: null, approvalFailure: null });
  });
});

// ---------------------------------------------------------------------------
// P3-93: the command is readable
// ---------------------------------------------------------------------------

describe('P3-93: the command the user is approving is readable', () => {
  it('wraps the parameter block instead of hiding it behind a scrollbar', () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(PENDING);
    });

    const pre = screen.getByTestId('tool-approval-parameters');

    // The whole command is in the DOM — it always was. What changed is whether
    // any of it past 468px could be SEEN.
    expect(pre.textContent).toContain('rmdir /s /q node_modules');
    expect(pre.textContent).toContain('npm install --no-audit');

    // The two properties that decide that. `pre` defaults to `white-space: pre`
    // with `overflow-auto`, which is precisely the clipping that was measured.
    expect(pre.className).toContain('whitespace-pre-wrap');
    expect(pre.style.overflowWrap).toBe('anywhere');

    // And it no longer scrolls sideways: the old class list carried
    // `overflow-auto`, which is both axes.
    expect(pre.className).toContain('overflow-y-auto');
    expect(pre.className).not.toMatch(/\boverflow-auto\b/);
  });

  it('the dialog is no longer fixed at a phone width', () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(PENDING);
    });

    const dialog = screen.getByRole('dialog');
    // `max-w-lg` is 32rem — the 512px box that measured 468px of usable width
    // against a 1073px command at 1500, 1200 and 1024 viewports alike.
    expect(dialog.className).not.toContain('max-w-lg');
    expect(dialog.className).toContain('max-w-3xl');
    // ...and it takes the room when the room is there, which is the half of
    // the finding about a dialog that "never widened even with 1000px of empty
    // screen beside it".
    expect(dialog.className).toContain('xl:max-w-5xl');
  });
});

// ---------------------------------------------------------------------------
// P3-93: the window is visible, and closing it is visible
// ---------------------------------------------------------------------------

describe('P3-93: the approval window', () => {
  it('counts down from the deadline the backend sent', () => {
    vi.useFakeTimers();
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(PENDING);
    });

    expect(screen.getByTestId('tool-approval-countdown')).toHaveTextContent('60s left');

    act(() => {
      vi.advanceTimersByTime(25_000);
    });
    expect(screen.getByTestId('tool-approval-countdown')).toHaveTextContent('35s left');
  });

  it('says the window closed, and stops offering the two buttons that cannot work', () => {
    vi.useFakeTimers();
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(PENDING);
    });

    expect(screen.queryByTestId('tool-approval-expired')).toBeNull();
    expect(screen.getByTestId('tool-approval-approve')).not.toBeDisabled();

    act(() => {
      vi.advanceTimersByTime(61_000);
    });

    // The dialog used to sit here looking live, and clicking Approve answered
    // a tool call that no longer existed.
    expect(screen.getByTestId('tool-approval-expired')).toBeInTheDocument();
    expect(screen.getByTestId('tool-approval-countdown')).toHaveTextContent(/expired/i);
    expect(screen.getByTestId('tool-approval-approve')).toBeDisabled();
    expect(screen.getByTestId('tool-approval-always-allow')).toBeDisabled();

    // Rejecting still works: the fail-safe direction is never taken away.
    expect(screen.getByTestId('tool-approval-reject')).not.toBeDisabled();
  });

  it('shows NO countdown when the backend did not send a deadline', () => {
    // NO FALLBACKS. A client-side default of 60 would be a second copy of a
    // server constant, and a countdown that disagrees with the timeout is
    // worse than no countdown.
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval({
        tool_call_id: 'call-2',
        tool_name: 'bash',
        tool_input: { command: 'ls' },
      });
    });
    expect(screen.queryByTestId('tool-approval-countdown')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P3-93: a failed approval says so
// ---------------------------------------------------------------------------

describe('P3-93: a refused resolution is reported', () => {
  it('surfaces the backend refusal instead of swallowing it', async () => {
    apiFetchMock.mockRejectedValueOnce(
      new Error('404: no pending approval for call-1; it may have timed out'),
    );

    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(PENDING);
    });

    await act(async () => {
      screen.getByTestId('tool-approval-approve').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Before: the store cleared pendingApproval, the catch logged in dev only,
    // and a stubbed 404 carrying this exact sentence produced no UI at all.
    await waitFor(() => {
      expect(screen.getByTestId('tool-approval-failure')).toBeInTheDocument();
    });
    expect(screen.getByTestId('tool-approval-failure-detail')).toHaveTextContent(
      /it may have timed out/i,
    );

    // And it can be acknowledged. The assertion is on the store rather than on
    // the DOM because AnimatePresence keeps the node mounted for its exit
    // animation, which never completes under jsdom.
    await act(async () => {
      screen.getByTestId('tool-approval-failure-dismiss').click();
    });
    expect(useToolsStore.getState().approvalFailure).toBeNull();
  });

  it('says nothing when the backend accepted the answer', async () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(PENDING);
    });

    await act(async () => {
      screen.getByTestId('tool-approval-approve').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(useToolsStore.getState().pendingApproval).toBeNull();
    });
    expect(useToolsStore.getState().approvalFailure).toBeNull();
    expect(screen.queryByTestId('tool-approval-failure')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// P3-165: the facts the server sends reach the person deciding
// ---------------------------------------------------------------------------

describe('P3-165: isolation and host execution are rendered', () => {
  it('states that approving runs code on this machine, and what contains it', () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval(PENDING);
    });

    const row = screen.getByTestId('tool-approval-isolation');
    expect(row).toHaveTextContent(/Runs on this machine/i);
    expect(row).toHaveTextContent(/Isolation: none/i);

    // risk_level from the EVENT, with no tool list fetched at all — the old
    // client could only read it from GET /v1/tools.
    expect(useToolsStore.getState().availableTools).toHaveLength(0);
    expect(screen.getByTestId('tool-approval-risk')).toHaveTextContent(/critical/i);
  });

  it('renders no isolation row at all when the server said nothing', () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval({
        tool_call_id: 'call-3',
        tool_name: 'read',
        tool_input: { path: 'a.txt' },
      });
    });
    // An absent declaration is not "no", and must not render as reassurance.
    expect(screen.queryByTestId('tool-approval-isolation')).toBeNull();
    expect(screen.queryByTestId('tool-approval-risk')).toBeNull();
  });

  it('M6: makes a direct host run visually stronger than a read-only container run', () => {
    render(<ToolApprovalDialog />);
    act(() => {
      useToolsStore.getState().requestApproval({
        tool_call_id: 'call-container-1',
        tool_name: 'CodeInterpreter',
        tool_input: { code: 'print(2 + 2)' },
        runs_code_on_host: false,
        isolation: 'container (network: bridge, read-only root filesystem)',
        risk_level: 'Medium',
        timeout_seconds: 60,
      });
    });

    const containerRow = screen.getByTestId('tool-approval-isolation');
    const containerRisk = screen.getByTestId('tool-approval-risk');
    expect(containerRow).toHaveAttribute('data-execution-target', 'container');
    expect(containerRow).toHaveTextContent(/Runs in a container on this machine/i);
    expect(containerRow).toHaveTextContent(/container \(network: bridge, read-only root filesystem\)/i);
    expect(containerRisk).toHaveTextContent(/medium/i);
    expect(containerRisk).not.toHaveTextContent(/critical/i);
    expect(containerRisk).toHaveAttribute('data-risk-level', 'medium');

    // Switch to a direct host run (same tool when no container runtime is
    // available, or Bash): the warning must be unmistakably stronger.
    act(() => {
      useToolsStore.getState().requestApproval({
        tool_call_id: 'call-host-1',
        tool_name: 'CodeInterpreter',
        tool_input: { code: 'print(2 + 2)' },
        runs_code_on_host: true,
        isolation: 'none',
        risk_level: 'Critical',
        timeout_seconds: 60,
      });
    });

    const hostRow = screen.getByTestId('tool-approval-isolation');
    const hostRisk = screen.getByTestId('tool-approval-risk');
    expect(hostRow).toHaveAttribute('data-execution-target', 'host');
    expect(hostRow).toHaveTextContent(/Runs on this machine/i);
    expect(hostRisk).toHaveTextContent(/critical/i);
    expect(hostRisk).toHaveAttribute('data-risk-level', 'critical');
    expect(hostRow.style.backgroundColor).not.toBe('');
    expect(hostRisk.style.backgroundColor).not.toBe('');
  });
});
