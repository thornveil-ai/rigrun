// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';

// ---------------------------------------------------------------------------
// codegenStore
//
// Zustand store tracking code generation (CodeInterpreter) execution state.
// Mirrors the researchStore pattern for consistency.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CodegenPhase = 'idle' | 'running' | 'complete' | 'error';

/**
 * WHERE the code ran. FINISH.md P0-352 / P0-540.
 *
 * The three values are the Go server's own vocabulary
 * (`codegen_handler.go`: isolationSandbox / isolationHost / isolationNone) and
 * are deliberately NOT collapsed into a boolean:
 *
 *   'sandbox'  inside a container, `--network none` for CUI.
 *   'host'     in a process on the user's own machine.
 *   'none'     nothing executed — a refusal or a validation failure.
 *
 * `null` is the FOURTH state and the one this store exists to keep: the event
 * carried no `isolation` member at all, which is what an older backend sends.
 * It must never render as 'sandbox' and must never render as 'host' either —
 * both are claims about where somebody's code ran, and nothing measured it.
 */
export type CodegenIsolation = 'sandbox' | 'host' | 'none';

/**
 * Narrow an `isolation` member off the wire, or null.
 *
 * A value this build does not recognise yields null rather than a guess. The
 * rule is the same one `narrowPhase` follows in codegen-message-block.tsx: a
 * state the renderer has not been taught is not-known, not the reassuring one.
 */
export function parseCodegenIsolation(raw: unknown): CodegenIsolation | null {
  return raw === 'sandbox' || raw === 'host' || raw === 'none' ? raw : null;
}

export interface CodegenFile {
  file_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  url: string;
}

export interface CodegenStartEvent {
  tool_use_id: string;
  code_preview: string;
  /**
   * The isolation the server INTENDED when it started this block.
   *
   * P0-540. The server's own comment on this member calls it intended rather
   * than actual, because a container can still fail to start after the event
   * is written — which is what `codegen.isolation` reports. Optional because
   * a backend predating P0-352 sends no such member, and absent is not
   * 'sandbox'.
   */
  isolation?: CodegenIsolation | null;
}

/**
 * The downgrade notice. FINISH.md P0-352 / P0-540.
 *
 * `codegen.start` has already said "sandbox" by the time this fires; this is
 * the moment that stopped being true, emitted WHILE the code runs rather than
 * reconciled afterwards. The `codegen.complete` that follows also carries
 * `isolation: 'host'`, so a client that ignores this still ends up with the
 * right answer — it just learns after the code has run, which for a security
 * disclosure is the difference between being able to stop it and not.
 */
export interface CodegenIsolationEvent {
  tool_use_id: string;
  isolation?: CodegenIsolation | null;
  /** The server's own words for why. Never paraphrased here. */
  reason?: string;
}

export interface CodegenFileEvent {
  tool_use_id: string;
  file_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  url: string;
}

export interface CodegenCompleteEvent {
  tool_use_id: string;
  exit_code: number;
  duration_ms: number;
  files_count: number;
  stdout?: string;
  /** Where it ACTUALLY ran. P0-352: stated on every branch, never omitempty. */
  isolation?: CodegenIsolation | null;
}

export interface CodegenErrorEvent {
  tool_use_id: string;
  error: string;
  stderr?: string;
  /** Where it ran, or 'none' when nothing executed. */
  isolation?: CodegenIsolation | null;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface CodegenStore {
  // State
  activeToolUseId: string | null;
  messageId: string | null;
  phase: CodegenPhase;
  // FINISH.md P3-66. The backend's codegen.complete carries the executed
  // program's real exit code -- codegen_handler.go emits result.ExitCode on
  // the sandbox path -- and this store used to throw it away. So a program
  // that crashed still set phase 'complete', and the block drew
  // "N files generated": a failure rendered as a success.
  //
  // null means the event carried no exit code at all. That is NOT the same as
  // zero and must never be rendered as one -- it is the unknown case.
  exitCode: number | null;
  codePreview: string;
  files: CodegenFile[];
  stdout: string;
  stderr: string;
  error: string | null;
  durationMs: number | null;
  /**
   * Where this run is isolated, as last STATED by the server.
   *
   * FINISH.md P0-540. `null` means no event has stated it — an older backend,
   * or nothing has started yet — and it is rendered as not-known. It is never
   * defaulted, in either direction: `'sandbox'` would tell a user their code
   * was contained when nothing said so, and `'host'` would accuse a server
   * that never spoke.
   */
  isolation: CodegenIsolation | null;
  /**
   * True once a `codegen.isolation` event downgraded this run mid-flight.
   *
   * Kept separately from `isolation` because "ran on the host" and "was
   * PROMISED a container and then ran on the host" are different facts, and
   * only the second is a broken promise the user is entitled to see named.
   */
  isolationDowngraded: boolean;
  /** The server's own reason for the downgrade. Null when there was none. */
  isolationReason: string | null;

  // Actions
  startCodegen: (data: CodegenStartEvent, messageId: string) => void;
  addFile: (data: CodegenFileEvent) => void;
  noteIsolation: (data: CodegenIsolationEvent) => void;
  completeCodegen: (data: CodegenCompleteEvent) => void;
  setError: (data: CodegenErrorEvent) => void;
  reset: () => void;
}

const initialState = {
  activeToolUseId: null as string | null,
  messageId: null as string | null,
  phase: 'idle' as CodegenPhase,
  exitCode: null as number | null,
  codePreview: '',
  files: [] as CodegenFile[],
  stdout: '',
  stderr: '',
  error: null as string | null,
  durationMs: null as number | null,
  isolation: null as CodegenIsolation | null,
  isolationDowngraded: false,
  isolationReason: null as string | null,
};

export const useCodegenStore = create<CodegenStore>((set) => ({
  ...initialState,

  startCodegen: (data, messageId) =>
    set({
      activeToolUseId: data.tool_use_id,
      messageId,
      phase: 'running',
      exitCode: null,
      codePreview: data.code_preview,
      files: [],
      stdout: '',
      stderr: '',
      error: null,
      durationMs: null,
      // The INTENDED isolation, or null when the event did not state one.
      // Explicitly cleared per run so a previous block's answer cannot be
      // read as this one's.
      isolation: data.isolation ?? null,
      isolationDowngraded: false,
      isolationReason: null,
    }),

  addFile: (data) =>
    set((state) => {
      // FIX: Validate tool_use_id to prevent files from a stale session
      // being appended to the current session if SSE events arrive out of order.
      if (state.activeToolUseId && data.tool_use_id !== state.activeToolUseId) {
        return state;
      }
      return {
        files: [
          ...state.files,
          {
            file_id: data.file_id,
            filename: data.filename,
            mime_type: data.mime_type,
            size_bytes: data.size_bytes,
            url: data.url,
          },
        ],
      };
    }),

  // FINISH.md P0-352 / P0-540. The downgrade, recorded the moment it is
  // announced rather than reconciled at completion.
  //
  // The tool_use_id guard is the same one addFile and completeCodegen use: a
  // late event from a superseded run must not relabel the run on screen.
  //
  // An event that states no isolation leaves `isolation` alone but still marks
  // the downgrade, because the EVENT's existence is itself the fact — the
  // server only emits it when a container failed to start.
  noteIsolation: (data) =>
    set((state) => {
      if (state.activeToolUseId && data.tool_use_id !== state.activeToolUseId) {
        return state;
      }
      return {
        isolation: data.isolation ?? state.isolation,
        isolationDowngraded: true,
        isolationReason: data.reason && data.reason.trim() ? data.reason.trim() : null,
      };
    }),

  completeCodegen: (data) =>
    set((state) => {
      // FIX: Validate tool_use_id to prevent a stale completion from marking
      // the current session as complete prematurely.
      if (state.activeToolUseId && data.tool_use_id !== state.activeToolUseId) {
        return state;
      }
      return {
        phase: 'complete' as CodegenPhase,
        exitCode: typeof data.exit_code === 'number' ? data.exit_code : null,
        durationMs: data.duration_ms,
        stdout: data.stdout ?? '',
        // The ACTUAL isolation. `?? state.isolation` keeps what a start or a
        // downgrade event established when completion says nothing, rather
        // than erasing a known answer with silence.
        isolation: data.isolation ?? state.isolation,
      };
    }),

  // FIX: Preserve stderr from the error event. Previously discarded stderr,
  // losing diagnostic output that helps users debug code execution failures.
  setError: (data) =>
    set((state) => ({
      phase: 'error' as CodegenPhase,
      error: data.error,
      stderr: data.stderr ?? '',
      isolation: data.isolation ?? state.isolation,
    })),

  // FIX: Create fresh arrays/values to avoid shared mutable references with
  // initialState. Prevents CUI file metadata from leaking across logout/login.
  reset: () => set({
    activeToolUseId: null,
    messageId: null,
    phase: 'idle' as CodegenPhase,
    exitCode: null,
    codePreview: '',
    files: [],
    stdout: '',
    stderr: '',
    error: null,
    durationMs: null,
    isolation: null,
    isolationDowngraded: false,
    isolationReason: null,
  }),
}));

// Register for global store reset (security: called on logout)
registerStoreReset('codegen', () => useCodegenStore.getState().reset());
