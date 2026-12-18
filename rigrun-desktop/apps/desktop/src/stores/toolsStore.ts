// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch } from '@/lib/api';

// ---------------------------------------------------------------------------
// toolsStore
//
// Zustand store tracking agentic tool use execution state. Updated in
// real-time by SSE events (tool_use, tool_result, tool_pending_approval,
// agentic_step, agentic_complete) dispatched from useStreamingChat ->
// useSendMessage.
//
// UI consumers:
//   - ToolCallBlock (inline in chat bubble) — reads individual tool calls
//   - AgenticProgress (below streaming message) — reads step/max/active
//   - ToolApprovalDialog — reads pendingApproval, calls resolveApproval
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A live always-allow grant, as reported by GET /v1/tools.
 *
 * P0-92: an always-allow grant used to be invisible after the click that made
 * it. It is now scoped to one agentic run, it expires, and it is listed here.
 */
export type ToolApprovalMode = 'ask' | 'sandboxed' | 'all';

function normalizeApprovalMode(raw: unknown): ToolApprovalMode {
  if (raw === 'sandboxed' || raw === 'all') {
    return raw;
  }
  return 'ask';
}

export interface AlwaysAllowGrant {
  tool_name: string;
  session_id: string;
  call_id: string;
  granted_at: string;
  expires_at: string;
}

export interface Tool {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;

  /**
   * P0-92: the API has always returned risk_level and permission per tool and
   * this type dropped both, so a RiskCritical Bash and a RiskHigh Edit rendered
   * identically everywhere that consumed it. They are carried now.
   */
  risk_level?: string;
  permission?: string;
  always_allow_grants?: AlwaysAllowGrant[];
}

export type ToolCallOutcome =
  | 'ok'
  | 'failed'
  | 'approval_timeout'
  | 'rejected'
  | 'abandoned'
  | 'blocked';

export interface ToolCall {
  id: string;
  toolName: string;
  input: Record<string, unknown>;
  status: 'pending' | 'running' | 'complete' | 'error';
  outcome?: ToolCallOutcome;
  output?: string;
  isError?: boolean;
  durationMs?: number;
}

/** Data for a tool call awaiting user approval before execution. */
export interface PendingApproval {
  toolCallId: string;
  toolName: string;
  toolInput: Record<string, unknown>;

  /**
   * P3-165: what approving this does to the machine, as the backend states it.
   *
   * The server has carried these on `tool_pending_approval` since 31B and the
   * desktop dropped them on the floor. `undefined` means the event did not say
   * — which is a different thing from "no" and is rendered as neither.
   */
  runsCodeOnHost?: boolean;
  isolation?: string;
  riskLevel?: string;

  /**
   * P3-93: seconds the backend will wait before auto-rejecting, from
   * `server.ApprovalWindow`. Not defaulted to 60 here: a client-side copy of
   * a server timeout is a countdown that will eventually be wrong, and a
   * countdown that is wrong is worse than none.
   */
  timeoutSeconds?: number;

  /**
   * P0-364: what the plan said this tool call was for, when the question came
   * from Code Mode. Absent for chat asks, which have no plan to quote.
   */
  callDescription?: string;

  /**
   * P0-364: whether a standing "always allow" grant can actually be made from
   * this prompt.
   *
   * `undefined` means the question did not say, which is the chat path, where
   * the grant has always been available. `false` is a positive statement that
   * it is not, and the button is hidden rather than offered — P0-92 is the row
   * for "Always Allow" buying nothing while saying it bought something.
   */
  alwaysAllowAvailable?: boolean;

  /** When this prompt arrived, so the countdown measures from the right zero. */
  requestedAt: number;
}

/**
 * A resolution the backend refused — P3-93.
 *
 * POST /v1/tools/approve answers 409 when the call is no longer pending
 * (expired, or already answered) and 404 when it never existed. Both used to
 * land in a `catch` that logged in development and did nothing else, on top of
 * a dialog that had already cleared itself. The user clicked Approve, the
 * dialog closed, the tool did not run, and the product said nothing at all —
 * a stubbed 404 carrying "no pending approval ... it may have timed out"
 * produced no UI whatsoever.
 */
export interface ApprovalFailure {
  toolName: string;
  approved: boolean;
  message: string;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface ToolsStore {
  // Available tools (fetched from GET /v1/tools)
  availableTools: Tool[];
  toolsEnabled: boolean;
  toolApprovalMode: ToolApprovalMode;

  // Active agentic session
  activeToolCalls: ToolCall[];
  agenticStep: number;
  agenticMaxSteps: number;
  isAgenticActive: boolean;

  // Tool approval (Feature 2: PermissionAsk flow)
  pendingApproval: PendingApproval | null;

  /**
   * The last answer the backend refused, or null. P3-93: this is what a
   * swallowed 409/404 becomes so that the UI can say a failed approval failed.
   */
  approvalFailure: ApprovalFailure | null;

  /**
   * Always-allow grants made during the current agentic run.
   *
   * P0-92: after clicking "Always Allow" there was nothing anywhere in the
   * product that could tell you the permission existed. These are populated
   * from the backend's `tool_always_allow_granted` SSE event and rendered
   * beside the agentic progress pill, with a Revoke control.
   *
   * They are cleared when the run completes, because a grant is scoped to its
   * run and can never apply again once that run has ended. GET
   * /v1/tools/grants remains the audit view for anything still live.
   */
  activeGrants: AlwaysAllowGrant[];

  // Actions
  fetchTools: () => Promise<void>;
  setToolsEnabled: (enabled: boolean) => void;
  fetchToolApprovalMode: () => Promise<ToolApprovalMode>;
  setToolApprovalMode: (mode: ToolApprovalMode) => Promise<ToolApprovalMode>;
  addToolCall: (data: { tool_call_id: string; tool_name: string; tool_input: Record<string, unknown> }) => void;
  completeToolCall: (data: {
    tool_call_id: string;
    output: string;
    is_error: boolean;
    duration_ms: number;
    outcome?: ToolCallOutcome;
  }) => void;
  updateAgenticStep: (data: { step: number; max_steps: number; tool_name?: string; status?: string }) => void;
  completeAgentic: () => void;

  /**
   * Set a tool call as pending approval.
   *
   * Two producers now: the chat SSE handler (`tool_pending_approval`) and the
   * Code Mode status poll (`pending_approval` on GET /v1/code/mode), which
   * carries the identical payload — P0-364 deliberately reused the wire shape
   * rather than minting a second one, so this takes one argument type and the
   * dialog stays one component.
   */
  requestApproval: (data: {
    tool_call_id: string;
    tool_name: string;
    tool_input: Record<string, unknown>;
    runs_code_on_host?: boolean;
    isolation?: string;
    risk_level?: string;
    timeout_seconds?: number;
    call_description?: string;
    always_allow_available?: boolean;
  }) => void;

  /**
   * Withdraw a question the backend is no longer waiting on, identified by the
   * call it was raised for.
   *
   * P0-364: a polled question can go away without the client answering it —
   * the window closed, the run was cancelled, the plan failed elsewhere. It is
   * scoped to a call ID on purpose: a Code Mode poll must never clear a chat
   * ask, and vice versa. A mismatched ID is a no-op, not a clear.
   */
  withdrawApproval: (toolCallId: string) => void;

  /** Clear a rendered approval failure once the user has seen it. */
  dismissApprovalFailure: () => void;

  /** Send the user's approval/rejection to the backend and clear the pending state. */
  resolveApproval: (toolCallId: string, approved: boolean, alwaysAllow?: boolean) => Promise<void>;

  /** Record an always-allow grant the backend reported (SSE handler). */
  recordGrant: (grant: AlwaysAllowGrant) => void;

  /** Revoke an always-allow grant via DELETE /v1/tools/grants. */
  revokeGrant: (sessionId: string, toolName: string) => Promise<void>;

  reset: () => void;
}

const initialState = {
  availableTools: [] as Tool[],
  toolsEnabled: false,
  toolApprovalMode: 'ask' as ToolApprovalMode,
  activeToolCalls: [] as ToolCall[],
  agenticStep: 0,
  agenticMaxSteps: 25,
  isAgenticActive: false,
  pendingApproval: null as PendingApproval | null,
  approvalFailure: null as ApprovalFailure | null,
  activeGrants: [] as AlwaysAllowGrant[],
};

export const useToolsStore = create<ToolsStore>((set, get) => ({
  ...initialState,

  fetchTools: async () => {
    try {
      const { getBackendUrlAsync } = await import('@/lib/api');
      const baseUrl = await getBackendUrlAsync();
      const data = await apiFetch<Tool[] | { tools?: Tool[] }>('/v1/tools', {
        baseUrl,
        timeoutMs: 10_000,
      });
      // Backend returns raw Tool[] array, not wrapped in {tools: [...]}
      const tools: Tool[] = Array.isArray(data) ? data : Array.isArray(data?.tools) ? data.tools : [];
      set({ availableTools: tools });
    } catch {
      // Best-effort fetch — don't block the UI
      if (process.env.NODE_ENV === 'development') {
        console.warn('[toolsStore] Failed to fetch tools');
      }
    }
  },

  setToolsEnabled: (enabled) => {
    set({ toolsEnabled: enabled });
    // Fetch tool list and current approval mode on enable
    if (enabled) {
      if (get().availableTools.length === 0) {
        void get().fetchTools();
      }
      void get().fetchToolApprovalMode();
    }
  },

  fetchToolApprovalMode: async () => {
    try {
      const raw = await apiFetch('/tools/approval-mode', {
        timeoutMs: 10_000,
      });
      const rec = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
      const mode = normalizeApprovalMode(
        typeof rec.tool_approval_mode === 'string' ? rec.tool_approval_mode : undefined,
      );
      set({ toolApprovalMode: mode });
      return mode;
    } catch {
      return get().toolApprovalMode;
    }
  },

  setToolApprovalMode: async (mode) => {
    const raw = await apiFetch('/tools/approval-mode', {
      method: 'PUT',
      body: JSON.stringify({ tool_approval_mode: mode }),
      timeoutMs: 10_000,
    });
    const rec = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const saved = normalizeApprovalMode(
      typeof rec.tool_approval_mode === 'string' ? rec.tool_approval_mode : mode,
    );
    const resolvedIds = Array.isArray(rec.resolved_tool_call_ids)
      ? rec.resolved_tool_call_ids.filter((id): id is string => typeof id === 'string')
      : [];
    set((state) => ({
      toolApprovalMode: saved,
      pendingApproval:
        state.pendingApproval && resolvedIds.includes(state.pendingApproval.toolCallId)
          ? null
          : state.pendingApproval,
    }));
    return saved;
  },

  addToolCall: (data) =>
    set((state) => ({
      isAgenticActive: true,
      activeToolCalls: [
        ...state.activeToolCalls,
        {
          id: data.tool_call_id,
          toolName: data.tool_name,
          input: data.tool_input,
          status: 'running',
        },
      ],
    })),

  completeToolCall: (data) =>
    set((state) => ({
      pendingApproval:
        state.pendingApproval?.toolCallId === data.tool_call_id
          ? null
          : state.pendingApproval,
      activeToolCalls: state.activeToolCalls.map((tc) =>
        tc.id === data.tool_call_id
          ? {
              ...tc,
              status: data.is_error ? 'error' as const : 'complete' as const,
              outcome: data.outcome,
              output: data.output,
              isError: data.is_error,
              durationMs: data.duration_ms,
            }
          : tc,
      ),
    })),

  updateAgenticStep: (data) =>
    set({
      agenticStep: data.step,
      agenticMaxSteps: data.max_steps,
      isAgenticActive: true,
    }),

  completeAgentic: () =>
    set({
      isAgenticActive: false,
      agenticStep: 0,
      activeToolCalls: [],
      pendingApproval: null,
      // A grant is scoped to the run it was made in, so once the run ends it
      // can never apply again. Anything still live is listed by
      // GET /v1/tools and GET /v1/tools/grants.
      activeGrants: [],
    }),

  requestApproval: (data) =>
    set({
      // A new question clears the answer to the previous one.
      approvalFailure: null,
      pendingApproval: {
        toolCallId: data.tool_call_id,
        toolName: data.tool_name,
        toolInput: data.tool_input ?? {},
        runsCodeOnHost: data.runs_code_on_host,
        isolation: data.isolation,
        riskLevel: data.risk_level,
        timeoutSeconds: data.timeout_seconds,
        callDescription: data.call_description,
        alwaysAllowAvailable: data.always_allow_available,
        requestedAt: Date.now(),
      },
    }),

  withdrawApproval: (toolCallId) =>
    set((state) =>
      state.pendingApproval?.toolCallId === toolCallId ? { pendingApproval: null } : {},
    ),

  dismissApprovalFailure: () => set({ approvalFailure: null }),

  resolveApproval: async (toolCallId, approved, alwaysAllow = false) => {
    // Clear UI state immediately so the dialog dismisses
    const pending = get().pendingApproval;
    set({ pendingApproval: null });

    try {
      const { getBackendUrlAsync } = await import('@/lib/api');
      const baseUrl = await getBackendUrlAsync();
      await apiFetch<unknown>('/v1/tools/approve', {
        baseUrl,
        method: 'POST',
        body: JSON.stringify({
          tool_call_id: toolCallId,
          tool_name: pending?.toolName ?? '',
          approved,
          always_allow: alwaysAllow,
        }),
        timeoutMs: 10_000,
      });
      // P0-92: the backend now answers 409 when the tool call is no longer
      // pending — an expired dialog, or one already answered. That used to be a
      // 200 that ran nothing and yet still granted always-allow permanently.
      // apiFetch throws on a non-2xx, so it lands in the catch below; the point
      // of this comment is that the throw is the correct, expected outcome and
      // must not be "fixed" by ignoring the status.
    } catch (err) {
      if (process.env.NODE_ENV === 'development') {
        console.error('[toolsStore] Failed to resolve tool approval:', err);
      }
      // P3-93: and it must not be swallowed either, which is what this catch
      // used to do. The dialog had already cleared itself, so a click that the
      // backend refused looked exactly like a click it honoured: the prompt
      // vanished, the tool did not run, and nothing on screen ever said so.
      // The refusal is now a state the dialog renders.
      set({
        approvalFailure: {
          toolName: pending?.toolName ?? '',
          approved,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  },

  recordGrant: (grant) =>
    set((state) => ({
      activeGrants: [
        // Re-granting the same tool in the same run replaces the old record
        // rather than stacking a second row for one permission.
        ...state.activeGrants.filter(
          (g) => !(g.session_id === grant.session_id && g.tool_name === grant.tool_name),
        ),
        grant,
      ],
    })),

  revokeGrant: async (sessionId, toolName) => {
    try {
      const { getBackendUrlAsync } = await import('@/lib/api');
      const baseUrl = await getBackendUrlAsync();
      await apiFetch<unknown>('/v1/tools/grants', {
        baseUrl,
        method: 'DELETE',
        body: JSON.stringify({ session_id: sessionId, tool_name: toolName }),
        timeoutMs: 10_000,
      });
      // Only drop the row once the backend has confirmed the revocation.
      // Removing it optimistically would show the user a permission as gone
      // while it was still in force — the same class of lie P0-92 is about.
      set((state) => ({
        activeGrants: state.activeGrants.filter(
          (g) => !(g.session_id === sessionId && g.tool_name === toolName),
        ),
      }));
    } catch (err) {
      if (process.env.NODE_ENV === 'development') {
        console.error('[toolsStore] Failed to revoke always-allow grant:', err);
      }
    }
  },

  // FIX: Create fresh arrays to avoid shared mutable references with initialState.
  // Without this, reset() reuses the same [] refs, so in-place mutations after
  // reset could corrupt initialState and leak data across logout/login cycles.
  reset: () => set({
    availableTools: [],
    toolsEnabled: false,
    toolApprovalMode: 'ask',
    activeToolCalls: [],
    agenticStep: 0,
    agenticMaxSteps: 25,
    isAgenticActive: false,
    pendingApproval: null,
    approvalFailure: null,
    activeGrants: [],
  }),
}));

// Register for global store reset (security: called on logout)
registerStoreReset('tools', () => useToolsStore.getState().reset());
