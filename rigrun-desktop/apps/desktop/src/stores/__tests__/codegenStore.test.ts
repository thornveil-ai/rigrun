// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — vi.hoisted ensures variables are available when vi.mock factories
// are hoisted to the top of the file by vitest's transform.
// ---------------------------------------------------------------------------

const { mockApiFetch } = vi.hoisted(() => ({
  mockApiFetch: vi.fn(),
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
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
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

// P0-225. store-registry is NOT a store — it is three free functions and two
// Maps, so it is the `@/lib/api` shape and the same conversion applies.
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

import {
  useCodegenStore,
  type CodegenStartEvent,
  type CodegenFileEvent,
  type CodegenCompleteEvent,
  type CodegenErrorEvent,
  type CodegenFile,
} from '../codegenStore';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeStartEvent(overrides: Partial<CodegenStartEvent> = {}): CodegenStartEvent {
  return {
    tool_use_id: 'tool-001',
    code_preview: 'print("hello world")',
    ...overrides,
  };
}

function makeFileEvent(overrides: Partial<CodegenFileEvent> = {}): CodegenFileEvent {
  return {
    tool_use_id: 'tool-001',
    file_id: 'file-abc',
    filename: 'output.png',
    mime_type: 'image/png',
    size_bytes: 2048,
    url: '/api/v1/files/file-abc',
    ...overrides,
  };
}

function makeCompleteEvent(overrides: Partial<CodegenCompleteEvent> = {}): CodegenCompleteEvent {
  return {
    tool_use_id: 'tool-001',
    exit_code: 0,
    duration_ms: 1500,
    files_count: 1,
    stdout: 'hello world\n',
    ...overrides,
  };
}

function makeErrorEvent(overrides: Partial<CodegenErrorEvent> = {}): CodegenErrorEvent {
  return {
    tool_use_id: 'tool-001',
    error: 'NameError: name "x" is not defined',
    stderr: 'Traceback (most recent call last):\n  File "main.py", line 1\n',
    ...overrides,
  };
}

function makeCodegenFile(overrides: Partial<CodegenFile> = {}): CodegenFile {
  return {
    file_id: 'file-001',
    filename: 'chart.svg',
    mime_type: 'image/svg+xml',
    size_bytes: 4096,
    url: '/api/v1/files/file-001',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('codegenStore — Zustand store for code generation execution sessions', () => {
  beforeEach(() => {
    useCodegenStore.getState().reset();
    mockApiFetch.mockReset();
  });

  // --------------------------------------------------------------------------
  // Initial state
  // --------------------------------------------------------------------------

  describe('initial state', () => {
    it('should start with idle phase, no active tool use, and empty files/output', () => {
      const state = useCodegenStore.getState();
      expect(state.activeToolUseId).toBeNull();
      expect(state.messageId).toBeNull();
      expect(state.phase).toBe('idle');
      expect(state.codePreview).toBe('');
      expect(state.files).toEqual([]);
      expect(state.stdout).toBe('');
      expect(state.stderr).toBe('');
      expect(state.error).toBeNull();
      expect(state.durationMs).toBeNull();
    });
  });

  // --------------------------------------------------------------------------
  // startCodegen
  // --------------------------------------------------------------------------

  describe('startCodegen', () => {
    it('should set activeToolUseId, messageId, and phase to running', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-50');

      const state = useCodegenStore.getState();
      expect(state.activeToolUseId).toBe('tool-001');
      expect(state.messageId).toBe('msg-50');
      expect(state.phase).toBe('running');
      expect(state.codePreview).toBe('print("hello world")');
      expect(state.files).toEqual([]);
      expect(state.stdout).toBe('');
      expect(state.error).toBeNull();
      expect(state.durationMs).toBeNull();
    });

    it('should clear stderr from a previous session', () => {
      // Simulate a prior error session that left stderr populated
      useCodegenStore.getState().startCodegen(makeStartEvent({ tool_use_id: 'old-tool' }), 'msg-1');
      useCodegenStore.getState().setError(makeErrorEvent({ tool_use_id: 'old-tool' }));
      expect(useCodegenStore.getState().stderr).not.toBe('');

      // Start new session
      useCodegenStore.getState().startCodegen(makeStartEvent({ tool_use_id: 'new-tool' }), 'msg-2');

      const state = useCodegenStore.getState();
      expect(state.activeToolUseId).toBe('new-tool');
      expect(state.stderr).toBe('');
      expect(state.error).toBeNull();
      expect(state.phase).toBe('running');
    });
  });

  // --------------------------------------------------------------------------
  // addFile
  // --------------------------------------------------------------------------

  describe('addFile', () => {
    it('should append a file to the files array', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');
      useCodegenStore.getState().addFile(makeFileEvent());

      const state = useCodegenStore.getState();
      expect(state.files).toHaveLength(1);
      expect(state.files[0]).toEqual({
        file_id: 'file-abc',
        filename: 'output.png',
        mime_type: 'image/png',
        size_bytes: 2048,
        url: '/api/v1/files/file-abc',
      });
    });

    it('should accumulate multiple files', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');

      useCodegenStore.getState().addFile(makeFileEvent({ file_id: 'f1', filename: 'a.png' }));
      useCodegenStore.getState().addFile(makeFileEvent({ file_id: 'f2', filename: 'b.csv' }));
      useCodegenStore.getState().addFile(makeFileEvent({ file_id: 'f3', filename: 'c.json' }));

      expect(useCodegenStore.getState().files).toHaveLength(3);
      expect(useCodegenStore.getState().files[2].filename).toBe('c.json');
    });

    it('should reject files when tool_use_id does not match (stale events)', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent({ tool_use_id: 'current-tool' }), 'msg-1');

      // Stale file event from a previous session
      useCodegenStore.getState().addFile(makeFileEvent({ tool_use_id: 'old-tool', file_id: 'stale-file' }));

      expect(useCodegenStore.getState().files).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // completeCodegen
  // --------------------------------------------------------------------------

  describe('completeCodegen', () => {
    it('should set phase to complete and capture stdout and duration', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');
      useCodegenStore.getState().addFile(makeFileEvent());
      useCodegenStore.getState().completeCodegen(makeCompleteEvent());

      const state = useCodegenStore.getState();
      expect(state.phase).toBe('complete');
      expect(state.durationMs).toBe(1500);
      expect(state.stdout).toBe('hello world\n');
      // Files should still be present
      expect(state.files).toHaveLength(1);
    });

    it('should validate tool_use_id and reject stale completions', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent({ tool_use_id: 'current-tool' }), 'msg-1');

      // Stale completion from a different session
      useCodegenStore.getState().completeCodegen(makeCompleteEvent({ tool_use_id: 'old-tool' }));

      const state = useCodegenStore.getState();
      expect(state.phase).toBe('running'); // Unchanged
      expect(state.durationMs).toBeNull();
    });

    it('should handle missing stdout gracefully', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');
      useCodegenStore.getState().completeCodegen(makeCompleteEvent({ stdout: undefined }));

      expect(useCodegenStore.getState().stdout).toBe('');
    });
  });

  // --------------------------------------------------------------------------
  // setError
  // --------------------------------------------------------------------------

  describe('setError', () => {
    it('should set phase to error and capture error message', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');
      useCodegenStore.getState().setError(makeErrorEvent());

      const state = useCodegenStore.getState();
      expect(state.phase).toBe('error');
      expect(state.error).toBe('NameError: name "x" is not defined');
    });

    it('should preserve stderr from the error event', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');
      useCodegenStore.getState().setError(makeErrorEvent({
        stderr: 'Traceback:\n  line 42\nSyntaxError: invalid syntax',
      }));

      const state = useCodegenStore.getState();
      expect(state.stderr).toBe('Traceback:\n  line 42\nSyntaxError: invalid syntax');
    });

    it('should handle missing stderr gracefully', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');
      useCodegenStore.getState().setError(makeErrorEvent({ stderr: undefined }));

      expect(useCodegenStore.getState().stderr).toBe('');
      expect(useCodegenStore.getState().error).toBe('NameError: name "x" is not defined');
    });
  });

  // --------------------------------------------------------------------------
  // reset
  // --------------------------------------------------------------------------

  describe('reset', () => {
    it('should clear all state with fresh containers', () => {
      // Populate the store with a full codegen session
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');
      useCodegenStore.getState().addFile(makeFileEvent());
      useCodegenStore.getState().completeCodegen(makeCompleteEvent());

      useCodegenStore.getState().reset();

      const state = useCodegenStore.getState();
      expect(state.activeToolUseId).toBeNull();
      expect(state.messageId).toBeNull();
      expect(state.phase).toBe('idle');
      expect(state.codePreview).toBe('');
      expect(state.files).toEqual([]);
      expect(state.stdout).toBe('');
      expect(state.stderr).toBe('');
      expect(state.error).toBeNull();
      expect(state.durationMs).toBeNull();
    });

    it('should produce a fresh files array that does not share reference with prior state', () => {
      useCodegenStore.getState().startCodegen(makeStartEvent(), 'msg-1');
      useCodegenStore.getState().addFile(makeFileEvent());
      const prevFiles = useCodegenStore.getState().files;

      useCodegenStore.getState().reset();

      const newFiles = useCodegenStore.getState().files;
      expect(newFiles).not.toBe(prevFiles);
      expect(newFiles).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // Multiple sessions
  // --------------------------------------------------------------------------

  describe('multiple sessions', () => {
    it('should clear previous session files when a second startCodegen is called', () => {
      // First session
      useCodegenStore.getState().startCodegen(makeStartEvent({ tool_use_id: 'session-1' }), 'msg-1');
      useCodegenStore.getState().addFile(makeFileEvent({ tool_use_id: 'session-1', file_id: 'f1' }));
      useCodegenStore.getState().addFile(makeFileEvent({ tool_use_id: 'session-1', file_id: 'f2' }));
      expect(useCodegenStore.getState().files).toHaveLength(2);

      // Second session replaces the first
      useCodegenStore.getState().startCodegen(makeStartEvent({ tool_use_id: 'session-2' }), 'msg-2');

      const state = useCodegenStore.getState();
      expect(state.activeToolUseId).toBe('session-2');
      expect(state.files).toEqual([]);
      expect(state.phase).toBe('running');
      expect(state.stdout).toBe('');
      expect(state.error).toBeNull();
    });

    it('should isolate file events between sessions via tool_use_id validation', () => {
      // Start session 1 and add files
      useCodegenStore.getState().startCodegen(makeStartEvent({ tool_use_id: 'sess-1' }), 'msg-1');
      useCodegenStore.getState().addFile(makeFileEvent({ tool_use_id: 'sess-1', file_id: 'f-old' }));

      // Start session 2 (clears files)
      useCodegenStore.getState().startCodegen(makeStartEvent({ tool_use_id: 'sess-2' }), 'msg-2');

      // Late-arriving file from session 1 should be rejected
      useCodegenStore.getState().addFile(makeFileEvent({ tool_use_id: 'sess-1', file_id: 'f-late' }));

      // File from session 2 should be accepted
      useCodegenStore.getState().addFile(makeFileEvent({ tool_use_id: 'sess-2', file_id: 'f-new' }));

      const state = useCodegenStore.getState();
      expect(state.files).toHaveLength(1);
      expect(state.files[0].file_id).toBe('f-new');
    });
  });
});
