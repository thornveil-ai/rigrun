// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';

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

const apiFetchMock = vi.fn();
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getBackendUrlAsync: async () => 'http://127.0.0.1:8787',
    getApiBaseLive: () => 'http://127.0.0.1:8787/api/v1',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

import { ToolApprovalSettings } from '../tool-approval-settings';
import { ToolApprovalDialog } from '@/features/chat/components/tool-approval-dialog';
import { ComposerToolApprovalChip } from '@/features/chat/components/composer-tool-approval-chip';
import { useToolsStore } from '@/stores/toolsStore';
import { useSidebarStore } from '@/stores/sidebarStore';

describe('W6: Tool approvals setting, Never-ask confirmation, composer chip, and dialog shortcut', () => {
  let serverMode: 'ask' | 'sandboxed' | 'all' = 'ask';

  beforeEach(() => {
    serverMode = 'ask';
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/tools/approval-mode' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as { tool_approval_mode: 'ask' | 'sandboxed' | 'all' };
        serverMode = body.tool_approval_mode;
        return { tool_approval_mode: serverMode };
      }
      if (path === '/tools/approval-mode') {
        return { tool_approval_mode: serverMode };
      }
      return {};
    });

    act(() => {
      useToolsStore.getState().reset();
      useSidebarStore.getState().closeSettings();
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('requires plain-English confirmation before saving "Never ask", and saves "sandboxed" immediately', async () => {
    render(<ToolApprovalSettings />);

    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /Ask every time/i })).toHaveAttribute('aria-checked', 'true');
    });

    // Selecting "Don't ask for sandboxed tools" saves immediately without confirmation.
    fireEvent.click(screen.getByRole('radio', { name: /Don't ask for sandboxed tools/i }));
    await waitFor(() => {
      expect(serverMode).toBe('sandboxed');
      expect(useToolsStore.getState().toolApprovalMode).toBe('sandboxed');
    });

    const putCountAfterSandboxed = apiFetchMock.mock.calls.filter(
      ([p, init]) => p === '/tools/approval-mode' && (init as RequestInit | undefined)?.method === 'PUT',
    ).length;
    expect(putCountAfterSandboxed).toBe(1);

    // Selecting "Never ask" opens the one-time confirmation instead of saving immediately.
    fireEvent.click(screen.getByRole('radio', { name: /Never ask/i }));
    expect(
      screen.getByText(/The assistant will run commands and change files without asking\./i),
    ).toBeInTheDocument();
    expect(serverMode).toBe('sandboxed');

    // Cancel keeps "sandboxed" without sending PUT.
    fireEvent.click(screen.getByTestId('tool-approval-never-cancel'));
    expect(
      screen.queryByText(/The assistant will run commands and change files without asking\./i),
    ).not.toBeInTheDocument();
    expect(serverMode).toBe('sandboxed');

    // Click "Never ask" again and confirm -> PUTs "all".
    fireEvent.click(screen.getByRole('radio', { name: /Never ask/i }));
    fireEvent.click(screen.getByTestId('tool-approval-never-confirm'));

    await waitFor(() => {
      expect(serverMode).toBe('all');
      expect(useToolsStore.getState().toolApprovalMode).toBe('all');
    });
    expect(screen.getByRole('radio', { name: /Never ask/i })).toHaveAttribute('aria-checked', 'true');
  });

  it('renders composer mode chip when Tools is on and opens Capabilities settings on click', async () => {
    serverMode = 'all';
    act(() => {
      useToolsStore.setState({ toolsEnabled: true, toolApprovalMode: 'all' });
    });

    render(<ComposerToolApprovalChip />);

    await waitFor(() => {
      expect(screen.getByTestId('composer-tool-approval-chip')).toHaveTextContent(/Never ask/i);
    });
    const chip = screen.getByTestId('composer-tool-approval-chip');

    fireEvent.click(chip);
    expect(useSidebarStore.getState().settingsOpen).toBe(true);
    expect(useSidebarStore.getState().settingsTab).toBe('capabilities');
  });

  it('provides a "Stop asking..." link in ToolApprovalDialog that opens Capabilities settings', () => {
    act(() => {
      useToolsStore.getState().requestApproval({
        tool_call_id: 'call_w6_1',
        tool_name: 'CodeInterpreter',
        tool_input: { code: 'print(42)' },
        runs_code_on_host: false,
        isolation: 'sandbox',
        risk_level: 'High',
        timeout_seconds: 60,
      });
    });

    render(<ToolApprovalDialog />);

    const link = screen.getByTestId('tool-approval-stop-asking');
    expect(link).toHaveTextContent(/Stop asking/i);

    fireEvent.click(link);
    expect(useSidebarStore.getState().settingsOpen).toBe(true);
    expect(useSidebarStore.getState().settingsTab).toBe('capabilities');
  });

  it('dismisses an already-waiting ToolApprovalDialog when the new mode resolves its call, and keeps it open when it does not', async () => {
    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/tools/approval-mode' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body ?? '{}')) as { tool_approval_mode: 'ask' | 'sandboxed' | 'all' };
        serverMode = body.tool_approval_mode;
        if (serverMode === 'all') {
          return { tool_approval_mode: serverMode, resolved_tool_call_ids: ['call_wait_bash'] };
        }
        return { tool_approval_mode: serverMode };
      }
      if (path === '/tools/approval-mode') {
        return { tool_approval_mode: serverMode };
      }
      return {};
    });

    act(() => {
      useToolsStore.getState().requestApproval({
        tool_call_id: 'call_wait_bash',
        tool_name: 'Bash',
        tool_input: { command: 'echo hi' },
        runs_code_on_host: true,
        isolation: 'host',
        risk_level: 'Critical',
        timeout_seconds: 60,
      });
    });

    render(
      <>
        <ToolApprovalDialog />
        <ToolApprovalSettings />
      </>,
    );

    expect(screen.getByTestId('tool-approval-approve')).toBeInTheDocument();

    // Switching to "sandboxed" does NOT resolve a host Bash call -> dialog stays waiting!
    fireEvent.click(screen.getByTestId('tool-approval-mode-sandboxed'));
    await waitFor(() => {
      expect(useToolsStore.getState().toolApprovalMode).toBe('sandboxed');
    });
    expect(useToolsStore.getState().pendingApproval?.toolCallId).toBe('call_wait_bash');
    expect(screen.getByTestId('tool-approval-approve')).toBeInTheDocument();

    // Switching to "Never ask" and confirming resolves call_wait_bash -> dialog dismisses immediately!
    fireEvent.click(screen.getByTestId('tool-approval-mode-all'));
    fireEvent.click(screen.getByTestId('tool-approval-never-confirm'));

    await waitFor(() => {
      expect(useToolsStore.getState().toolApprovalMode).toBe('all');
      expect(useToolsStore.getState().pendingApproval).toBeNull();
    });

    // Also verify completeToolCall clears a matching pendingApproval on tool_result arrival
    act(() => {
      useToolsStore.getState().requestApproval({
        tool_call_id: 'call_sse_done',
        tool_name: 'CodeInterpreter',
        tool_input: { code: '1+1' },
        timeout_seconds: 60,
      });
      useToolsStore.getState().completeToolCall({
        tool_call_id: 'call_sse_done',
        output: '2',
        is_error: false,
        duration_ms: 15,
      });
    });
    expect(useToolsStore.getState().pendingApproval).toBeNull();
  });
});
