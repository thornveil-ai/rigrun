// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockGetBackendUrlAsync, mockApiFetch } = vi.hoisted(() => ({
  mockGetBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
  mockApiFetch: vi.fn().mockResolvedValue({}),
}));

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
    apiFetch: mockApiFetch,
    getBackendUrlAsync: mockGetBackendUrlAsync,
    API_BASE: 'http://127.0.0.1:8787/api/v1',
    // P0-218: NOT in this file's original hand-list, and added deliberately.
    // Under `...actual` an export nobody names is the REAL one, and this is a
    // function that opens a socket. It throws rather than returning a benign
    // value so that an unstubbed call is a visible failure, not a quiet nothing.
    apiFetchRaw: vi.fn(async () => {
      throw new Error('P0-218: apiFetchRaw reached the network in a test that never stubbed it');
    }),
  };
});

// P0-225 spike. store-registry is NOT a store — it is three free functions and
// two Maps, so it is the `@/lib/api` shape and the same conversion applies.
// `registerStoreReset` and `registerStoreRef` are `Map.set` and are safe real;
// `resetAllStores` is the one with teeth (it destroys SecureStorage and purges
// three localStorage prefixes), so it is the named override — the same rule as
// apiFetch/apiFetchRaw, for the same reason.
vi.mock('@/lib/store-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/store-registry')>();
  return {
    ...actual,
    resetAllStores: vi.fn(),
  };
});

import { useToolsStore, type Tool, type ToolCall } from '../toolsStore';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('toolsStore — Zustand store for agentic tool execution state', () => {
  beforeEach(() => {
    useToolsStore.getState().reset();
    vi.restoreAllMocks();
    // Re-assign the mocks since restoreAllMocks clears them
    mockGetBackendUrlAsync.mockResolvedValue('http://127.0.0.1:8787');
    mockApiFetch.mockResolvedValue({});
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with empty tools, tools disabled, and no agentic activity', () => {
      const state = useToolsStore.getState();
      expect(state.availableTools).toEqual([]);
      expect(state.toolsEnabled).toBe(false);
      expect(state.activeToolCalls).toEqual([]);
      expect(state.agenticStep).toBe(0);
      expect(state.agenticMaxSteps).toBe(25);
      expect(state.isAgenticActive).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // fetchTools
  // --------------------------------------------------------------------------

  describe('fetchTools', () => {
    it('should populate availableTools from backend response (array)', async () => {
      const tools: Tool[] = [
        { name: 'web_search', description: 'Search the web' },
        { name: 'code_exec', description: 'Execute code' },
      ];

      // Store calls apiFetch which returns parsed data directly
      mockApiFetch.mockResolvedValueOnce(tools);

      await useToolsStore.getState().fetchTools();

      expect(useToolsStore.getState().availableTools).toHaveLength(2);
      expect(useToolsStore.getState().availableTools[0].name).toBe('web_search');
    });

    it('should handle wrapped {tools: [...]} backend response', async () => {
      const tools: Tool[] = [{ name: 'web_search', description: 'Search' }];

      mockApiFetch.mockResolvedValueOnce({ tools });

      await useToolsStore.getState().fetchTools();

      expect(useToolsStore.getState().availableTools).toHaveLength(1);
    });

    it('should not crash on fetch failure', async () => {
      mockApiFetch.mockRejectedValueOnce(new Error('Network error'));

      // Should not throw
      await useToolsStore.getState().fetchTools();

      expect(useToolsStore.getState().availableTools).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // setToolsEnabled
  // --------------------------------------------------------------------------

  describe('setToolsEnabled', () => {
    it('should toggle toolsEnabled state', () => {
      useToolsStore.getState().setToolsEnabled(true);
      expect(useToolsStore.getState().toolsEnabled).toBe(true);

      useToolsStore.getState().setToolsEnabled(false);
      expect(useToolsStore.getState().toolsEnabled).toBe(false);
    });
  });

  // --------------------------------------------------------------------------
  // addToolCall / completeToolCall
  // --------------------------------------------------------------------------

  describe('tool call lifecycle', () => {
    it('addToolCall should add a running tool call and set isAgenticActive', () => {
      useToolsStore.getState().addToolCall({
        tool_call_id: 'tc-1',
        tool_name: 'web_search',
        tool_input: { query: 'vitest' },
      });

      const state = useToolsStore.getState();
      expect(state.isAgenticActive).toBe(true);
      expect(state.activeToolCalls).toHaveLength(1);
      expect(state.activeToolCalls[0]).toMatchObject({
        id: 'tc-1',
        toolName: 'web_search',
        status: 'running',
      });
    });

    it('completeToolCall should mark a tool call as complete', () => {
      useToolsStore.getState().addToolCall({
        tool_call_id: 'tc-1',
        tool_name: 'web_search',
        tool_input: {},
      });

      useToolsStore.getState().completeToolCall({
        tool_call_id: 'tc-1',
        output: 'Results found',
        is_error: false,
        duration_ms: 150,
      });

      const tc = useToolsStore.getState().activeToolCalls[0];
      expect(tc.status).toBe('complete');
      expect(tc.output).toBe('Results found');
      expect(tc.isError).toBe(false);
      expect(tc.durationMs).toBe(150);
    });

    it('completeToolCall should mark a tool call as error when is_error is true', () => {
      useToolsStore.getState().addToolCall({
        tool_call_id: 'tc-err',
        tool_name: 'code_exec',
        tool_input: {},
      });

      useToolsStore.getState().completeToolCall({
        tool_call_id: 'tc-err',
        output: 'SyntaxError',
        is_error: true,
        duration_ms: 50,
      });

      const tc = useToolsStore.getState().activeToolCalls[0];
      expect(tc.status).toBe('error');
      expect(tc.isError).toBe(true);
    });

    it('completeToolCall keeps the outcome', () => {
      useToolsStore.getState().addToolCall({
        tool_call_id: 'tc-timeout',
        tool_name: 'CodeInterpreter',
        tool_input: { code: 'print(1)' },
      });

      useToolsStore.getState().completeToolCall({
        tool_call_id: 'tc-timeout',
        output: 'Did not run: the approval request timed out after 60 seconds.',
        is_error: true,
        duration_ms: 0,
        outcome: 'approval_timeout',
      });

      const tc = useToolsStore.getState().activeToolCalls[0];
      expect(tc.status).toBe('error');
      expect(tc.outcome).toBe('approval_timeout');
    });
  });

  // --------------------------------------------------------------------------
  // updateAgenticStep / completeAgentic
  // --------------------------------------------------------------------------

  describe('agentic step tracking', () => {
    it('updateAgenticStep should track step progress', () => {
      useToolsStore.getState().updateAgenticStep({
        step: 3,
        max_steps: 10,
      });

      const state = useToolsStore.getState();
      expect(state.agenticStep).toBe(3);
      expect(state.agenticMaxSteps).toBe(10);
      expect(state.isAgenticActive).toBe(true);
    });

    it('completeAgentic should reset agentic state', () => {
      useToolsStore.getState().updateAgenticStep({ step: 5, max_steps: 10 });
      useToolsStore.getState().completeAgentic();

      const state = useToolsStore.getState();
      expect(state.isAgenticActive).toBe(false);
      expect(state.agenticStep).toBe(0);
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should restore the store to initial state', () => {
      useToolsStore.getState().addToolCall({
        tool_call_id: 'tc-1',
        tool_name: 'search',
        tool_input: {},
      });
      useToolsStore.getState().updateAgenticStep({ step: 5, max_steps: 10 });

      useToolsStore.getState().reset();

      const state = useToolsStore.getState();
      expect(state.availableTools).toEqual([]);
      expect(state.toolsEnabled).toBe(false);
      expect(state.activeToolCalls).toEqual([]);
      expect(state.agenticStep).toBe(0);
      expect(state.isAgenticActive).toBe(false);
    });
  });
});
