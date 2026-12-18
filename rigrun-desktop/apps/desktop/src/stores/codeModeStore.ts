// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch, apiErrorStatus } from '@/lib/api';
import { useToolsStore } from '@/stores/toolsStore';

// ---------------------------------------------------------------------------
// codeModeStore
//
// Frontend state for the Code Mode feature. Code Mode lets the user describe
// a coding task; the backend generates a multi-step plan, the user reviews/
// approves it, and the backend executes tool calls (read_file, write_file,
// edit_file, execute_command, search_files, search_content) autonomously.
//
// Backend API:
//   GET  /api/v1/code/mode  → status
//   POST /api/v1/code/mode  → { command, task? }
//
// States: Off → Idle → Planning → Review → Executing → Paused
// ---------------------------------------------------------------------------

// FINISH.md P3-66. 'Unknown' is part of this union because the BACKEND
// already produces it: plan.CodeModeState.String() returns the literal
// "Unknown" for any state outside its six constants. The desktop used to take
// that string, fail to find it in STATE_COLORS, and fall back to the "Off"
// tile -- so the one value the server sends to say "I cannot tell you what
// state this is" was drawn as the definite statement "code mode is not
// running". That is P3-132 ('unknown' drawn as "Down") in a second place.
//
// It is the zero value of nothing and is never set by a successful command;
// it exists so an unrecognised state has somewhere honest to land.
export type CodeModeState =
  | 'Off'
  | 'Idle'
  | 'Planning'
  | 'Review'
  | 'Executing'
  | 'Paused'
  | 'Unknown';

/**
 * Whether Code Mode can take a NEW task right now.
 *
 * FINISH.md P0-1080. This predicate is the whole contract between the one
 * composer and Code Mode, and it exists as a function rather than as an
 * `=== 'Idle'` written in two places because two places is how the composer
 * and the panel came to disagree about which box was the front door.
 *
 * Idle is the only state the backend accepts a `task` command in: Planning is
 * already working on one, Review and Paused are holding a plan the user has
 * not answered yet, and Executing is running it. Sending a task into any of
 * those is a request the server refuses, so the composer must not claim it
 * will be taken.
 */
export function codeModeAcceptsTask(state: CodeModeState): boolean {
  return state === 'Idle';
}

/**
 * Whether Code Mode is in the middle of work that losing its panel destroys.
 *
 * FINISH.md P0-1081. The 2026-09-15 audit watched a chat artifact auto-open
 * over a Code Mode panel at t+97s and take a `Generating plan...` run with it:
 * "One content panel, two owners, last writer wins, no warning." This is the
 * fact `contentPanelStore` consults before it lets an occupant be replaced.
 *
 * `loading` is in here on purpose and is not redundant with Planning: the
 * submit is in flight for a round trip BEFORE the server's answer moves
 * `state`, and that gap is exactly when the artifact stream arrives.
 *
 * Review and Paused count as busy even though nothing is executing. Both hold
 * a plan that `toggle` off discards (see the 'Off' arm of toggle), and a plan
 * the user has not answered yet is work, not idle state.
 */
export function codeModeIsBusy(state: CodeModeState, loading: boolean): boolean {
  if (loading) return true;
  return (
    state === 'Planning' || state === 'Review' || state === 'Executing' || state === 'Paused'
  );
}

export interface PlanStep {
  id: string;
  description: string;
  status: 'Pending' | 'Running' | 'Complete' | 'Failed' | 'Skipped';
  result?: string;
  error?: string;
}

export interface CodeModePlan {
  id: string;
  description: string;
  status: string;
  progress: string;
  duration?: string;
  steps: PlanStep[];
}

/**
 * The tool-approval question a Code Mode run is blocked on.
 *
 * FINISH.md P0-364. Code Mode's Ask-level tools were refused by
 * DenyHighRiskCallback with nobody asked and nothing shown — the row's phrase
 * is "an 'ask' tier that cannot ask". The approval dialog, the approval
 * endpoint and the blocking registry all already existed and were already used
 * by the chat agentic loop; what was missing was the join.
 *
 * Code Mode has no SSE stream, so the question rides the status poll this store
 * already runs. The payload is byte-identical to the `tool_pending_approval`
 * SSE event (the server embeds that exact struct), which is why it can be
 * handed straight to toolsStore.requestApproval and rendered by the one
 * ToolApprovalDialog rather than by a second dialog that would drift from it.
 */
export interface CodeModePendingApproval {
  tool_call_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  runs_code_on_host?: boolean;
  isolation?: string;
  risk_level?: string;
  /** Seconds REMAINING, recomputed by the server on every poll — not the window. */
  timeout_seconds?: number;
  call_description?: string;
  always_allow_available?: boolean;
}

export interface CodeModeStatus {
  state: CodeModeState;
  active: boolean;
  summary: string;
  formatted_plan?: string;
  plan?: CodeModePlan;
  /**
   * Why the previous approved run ended, when it failed.
   *
   * FINISH.md P0-240. Approve produced `new_state=Executing` and then, two
   * seconds later, `state=Idle` with zero steps run and nothing shown. The
   * server archived the failed plan (so `plan` went away) and emitted the
   * failure to an event handler that had no production caller, leaving the
   * status poll -- the ONLY channel this panel reads -- with no field capable
   * of carrying a failure. This is that field.
   */
  last_error?: string;

  /**
   * P0-364: the question this run is waiting on, or absent when there is none.
   *
   * Unlike `plan`, absence here IS a claim. The server computes this field on
   * every Code Mode response, so its absence means "nothing is pending" rather
   * than "not asked for" — which is what makes it safe to withdraw a prompt
   * when it stops appearing. See the P0-146 note on applyStatus for the
   * asymmetry this deliberately does not share.
   */
  pending_approval?: CodeModePendingApproval;
}

interface CodeModeStore {
  /** Current state of the code mode state machine. */
  state: CodeModeState;
  /** Whether code mode is active (not Off). */
  active: boolean;
  /** Human-readable summary of current state. */
  summary: string;
  /** Current plan (null if none). */
  plan: CodeModePlan | null;
  /** Formatted plain-text plan for display. */
  formattedPlan: string;
  /** Whether an API call is in flight. */
  loading: boolean;
  /** Last error message. */
  error: string | null;
  /** Poll interval ID for execution tracking. */
  pollIntervalId: ReturnType<typeof setInterval> | null;
  // Actions
  /** Toggle code mode on/off. */
  toggle: () => Promise<void>;
  /** Submit a task for planning. */
  submitTask: (task: string) => Promise<void>;
  /** Approve the current plan. */
  approve: () => Promise<void>;
  /** Reject the current plan. */
  reject: () => Promise<void>;
  /** Pause execution. */
  pause: () => Promise<void>;
  /** Resume execution. */
  resume: () => Promise<void>;
  /** Cancel current operation. */
  cancel: () => Promise<void>;
  /** Fetch current status from backend. */
  fetchStatus: () => Promise<void>;
  /** Start polling for execution progress. */
  startPolling: () => void;
  /** Stop polling. */
  stopPolling: () => void;
  /** Reset store to initial state. */
  reset: () => void;
}

// ---------------------------------------------------------------------------
// FINISH.md P3-66. Both of these used to be raw `fetch` against the
// module-load-constant `API_BASE`, with no Authorization header -- the exact
// frozen-at-import bug `lib/api.ts` documents as fixed elsewhere, and a
// straight bypass of the app's HTTP layer. 36B's brave_api.go finding is the
// same shape: a gate that lives in an abstraction only covers the callers who
// go through the abstraction. `apiFetch` resolves the base live (so a backend
// changed in Settings takes effect) and attaches the bearer token.
// ---------------------------------------------------------------------------

function commandError(e: unknown, fallback: string): Error {
  const status = apiErrorStatus(e);
  if (e instanceof Error && e.message) return e;
  return new Error(status ? `${fallback} (${status})` : fallback);
}

/**
 * How long the client waits for a Code Mode plan, in milliseconds.
 *
 * FINISH.md P0-240. This MUST stay >= the server's own CodeModePlanningBudget
 * (internal/server/codemode_handlers.go, currently 180s), because a client that
 * gives up on a request the server is still honouring produces two answers to
 * one question: the field report is "when it crosses 30 s the user is told 'try
 * again' while the plan arrives anyway via polling".
 *
 * The default here was DEFAULT_TIMEOUT_MS (30s), and MEASURED plan-generation
 * latency on the development box was 17.1s / 68.8s / 91.0s across the three
 * installed models — so the client was aborting runs that were working. The
 * measurement and how to re-derive it live in
 * go-server/internal/plan/plan_latency_measured_test.go.
 *
 * Only plan generation gets this budget. Every other Code Mode command is a
 * state transition that returns immediately and keeps the normal timeout, so a
 * hung backend still fails fast for approve/pause/cancel.
 */
const PLAN_GENERATION_TIMEOUT_MS = 190_000;

let commandEpoch = 0;

async function sendCommand(command: string, task?: string): Promise<CodeModeStatus> {
  commandEpoch += 1;
  const body: Record<string, string> = { command };
  if (task) body.task = task;
  try {
    return await apiFetch<CodeModeStatus>('/code/mode', {
      method: 'POST',
      body: JSON.stringify(body),
      ...(task ? { timeoutMs: PLAN_GENERATION_TIMEOUT_MS } : {}),
    });
  } catch (e) {
    throw commandError(e, 'Code mode error');
  } finally {
    commandEpoch += 1;
  }
}

async function getStatus(): Promise<CodeModeStatus> {
  try {
    return await apiFetch<CodeModeStatus>('/code/mode', { method: 'GET' });
  } catch (e) {
    throw commandError(e, 'Failed to get code mode status');
  }
}

// narrowState — anything the backend names that this app has not been taught
// is 'Unknown'. Never defaults to 'Off': not knowing the state is not the
// same as knowing code mode is off, and only one of those two is a claim.
const KNOWN_STATES: readonly string[] = ['Off', 'Idle', 'Planning', 'Review', 'Executing', 'Paused'];

function narrowState(raw: string | null | undefined): CodeModeState {
  return typeof raw === 'string' && KNOWN_STATES.includes(raw)
    ? (raw as CodeModeState)
    : 'Unknown';
}

/**
 * Which of the two response shapes an endpoint actually returns.
 *
 * FINISH.md P0-146. The server has TWO response types for this one path and
 * this file treated them as one:
 *
 *   CodeModeStatusResponse  {state, active, summary}
 *     — GET /v1/code/mode, and the commands toggle / on / off / status /
 *       approve / resume.
 *   CodeModePlanResponse    {state, active, summary, plan?, formatted_plan?}
 *     — the commands task / plan / reject / pause / cancel.
 *
 * `approve` returning status-only is deliberate on the server side: the comment
 * on handleCodeModeAction says it answers status-only "to avoid reading plan
 * fields concurrently with the executor". So the absence of `plan` on an
 * approve is the server declining to read a value that is being mutated — it is
 * silence, not the statement "there is no plan".
 */
type ResponseShape =
  /** {state, active, summary} only. `plan` is ABSENT because it was not asked for. */
  | 'status-only'
  /** May carry `plan`/`formatted_plan`; their absence means there is no plan. */
  | 'carries-plan';

/**
 * The Code Mode tool-approval question this client is currently showing, by
 * call ID, or null.
 *
 * P0-364. It is module-level rather than a store field because it is not app
 * state anyone renders — it is the one fact syncPendingApproval needs to avoid
 * two failure modes, and both were reachable:
 *
 *   - RE-SURFACING. The poll repeats the same question every two seconds. Calling
 *     requestApproval each time would reset `requestedAt`, so the countdown would
 *     restart at the remaining time on every tick and NEVER reach zero, on a
 *     prompt the server has already stopped waiting for. That is P3-93's
 *     "expired prompt sitting there looking live", rebuilt by a poll.
 *   - CLEARING SOMEONE ELSE'S QUESTION. The chat agentic loop writes to the same
 *     `pendingApproval` slot over SSE. Withdrawing by call ID means a Code Mode
 *     poll can only ever retract the question it put there itself.
 */
let surfacedCodeModeCallId: string | null = null;

/**
 * Put the run's pending tool-approval question in front of the user, or take it
 * away when the backend stops waiting on it.
 *
 * It writes to toolsStore, not this one, deliberately: the question a Code Mode
 * run is blocked on is the SAME question a chat run is blocked on, answered on
 * the same endpoint by the same dialog. A second copy of that state is a second
 * dialog, and two dialogs describing one permission is how the isolation fields
 * went missing from one of them (P3-165).
 */
function syncPendingApproval(status: CodeModeStatus): void {
  const tools = useToolsStore.getState();
  const ask = status.pending_approval;

  if (ask?.tool_call_id) {
    if (surfacedCodeModeCallId !== ask.tool_call_id) {
      surfacedCodeModeCallId = ask.tool_call_id;
      tools.requestApproval(ask);
    }
    return;
  }

  // Absent means nothing is pending -- see CodeModeStatus.pending_approval for
  // why that is a claim here and silence elsewhere.
  if (surfacedCodeModeCallId !== null) {
    const withdrawn = surfacedCodeModeCallId;
    surfacedCodeModeCallId = null;
    tools.withdrawApproval(withdrawn);
  }
}

// applyStatus has one side effect and it is this one, stated rather than hidden:
// it syncs the pending tool-approval question. It lives here because every
// Code Mode response in this file passes through applyStatus, and nine call
// sites is nine places to forget one -- which is the defect class this feature
// has produced three times already (P1-7, P0-146, P0-240).
function applyStatus(status: CodeModeStatus, shape: ResponseShape): Partial<CodeModeStore> {
  syncPendingApproval(status);

  const base: Partial<CodeModeStore> = {
    state: narrowState(status.state),
    active: status.active,
    summary: status.summary,
    loading: false,
    // P0-240: a run that failed must not clear the error back to null. `null`
    // here was how a plan that died two seconds after Approve left the panel
    // reading "Describe a task to get started" with nothing wrong on screen.
    // Absent `last_error` still means "no failure to report" -- the server
    // omits it only when the last run succeeded or none has run.
    error: status.last_error ?? null,
  };

  // FINISH.md P0-146 — THE DEFECT A MOCK HID.
  //
  // This used to be unconditional:
  //     plan: status.plan ?? null,
  //     formattedPlan: status.formatted_plan ?? '',
  // applied to EVERY response, including the four that never carry those
  // fields. The consequence ran the whole length of an execution:
  //
  //   approve  → status-only → plan set to null. The plan the user just
  //              approved is erased at the instant execution starts.
  //   poll     → GET is status-only → plan stays null for every 2s tick.
  //   fetchStatus on mount → same.
  //
  // So the Code Mode plan panel is empty for exactly the period it exists to
  // cover. codeModeStore.test.ts could not see it because its mock answered
  // `approve` with a body containing `plan` — a shape this endpoint does not
  // produce — and then asserted the store had stored it. The test was about
  // the mock.
  //
  // Same asymmetry lib/api.ts already applies to rolling_alias: absent is not
  // a claim, and only a positive statement may overwrite a known value.
  if (shape === 'status-only') return base;

  return { ...base, plan: status.plan ?? null, formattedPlan: status.formatted_plan ?? '' };
}

export const useCodeModeStore = create<CodeModeStore>((set, get) => ({
  state: 'Off',
  active: false,
  summary: '',
  plan: null,
  formattedPlan: '',
  loading: false,
  error: null,
  pollIntervalId: null,

  toggle: async () => {
    set({ loading: true, error: null });
    try {
      const status = await sendCommand('toggle');
      set(applyStatus(status, 'status-only'));
      // Stop polling if toggled off. 'Off' is a POSITIVE statement that nothing
      // is running, so unlike the silence of a status-only response it is a
      // reason to drop the plan -- there is nothing left for it to describe.
      if (status.state === 'Off') {
        get().stopPolling();
        set({ plan: null, formattedPlan: '' });
      }
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  submitTask: async (task: string) => {
    set({ loading: true, error: null });
    try {
      // `task` answers with CodeModePlanResponse -- this is where the plan and
      // its formatted rendering actually arrive.
      const status = await sendCommand('task', task);
      set(applyStatus(status, 'carries-plan'));
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  approve: async () => {
    set({ loading: true, error: null });
    try {
      const status = await sendCommand('approve');
      set(applyStatus(status, 'status-only'));
      // Start polling for execution progress
      if (status.state === 'Executing') get().startPolling();
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  reject: async () => {
    set({ loading: true, error: null });
    try {
      const status = await sendCommand('reject');
      set(applyStatus(status, 'carries-plan'));
      get().stopPolling();
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  pause: async () => {
    set({ loading: true, error: null });
    try {
      const status = await sendCommand('pause');
      set(applyStatus(status, 'carries-plan'));
      get().stopPolling();
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  resume: async () => {
    set({ loading: true, error: null });
    try {
      const status = await sendCommand('resume');
      set(applyStatus(status, 'status-only'));
      if (status.state === 'Executing') get().startPolling();
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  cancel: async () => {
    set({ loading: true, error: null });
    try {
      const status = await sendCommand('cancel');
      set(applyStatus(status, 'carries-plan'));
      get().stopPolling();
    } catch (e) {
      set({ loading: false, error: (e as Error).message });
    }
  },

  fetchStatus: async () => {
    const epoch = commandEpoch;
    try {
      const status = await getStatus();
      if (commandEpoch !== epoch) return;
      set(applyStatus(status, 'status-only'));
    } catch (e) {
      if (commandEpoch !== epoch) return;
      set({ error: (e as Error).message });
    }
  },

  // FINISH.md P3-66. `fetchHistory` and the `history` array it filled were
  // removed rather than wired. Nothing in the app ever read `history` -- no
  // panel, no list, no menu -- so wiring it would have been building a feature
  // under cover of fixing a defect. The backend's history command is still
  // there for whoever builds that UI. An absent feature beats a facade.

  startPolling: () => {
    const { pollIntervalId } = get();
    if (pollIntervalId) return; // Already polling
    const id = setInterval(async () => {
      const epoch = commandEpoch;
      try {
        const status = await getStatus();
        if (commandEpoch !== epoch) return;
        set(applyStatus(status, 'status-only'));
        // Stop polling if execution finished
        if (status.state !== 'Executing') {
          get().stopPolling();
        }
      } catch { /* continue polling */ }
    }, 2000);
    set({ pollIntervalId: id });
  },

  stopPolling: () => {
    const { pollIntervalId } = get();
    if (pollIntervalId) {
      clearInterval(pollIntervalId);
      set({ pollIntervalId: null });
    }
  },

  reset: () => {
    get().stopPolling();
    // P0-364: a logout must not leave this client believing it is still showing
    // a question, or the next run's first poll would decline to surface one.
    surfacedCodeModeCallId = null;
    set({
      state: 'Off',
      active: false,
      summary: '',
      plan: null,
      formattedPlan: '',
      loading: false,
      error: null,
      pollIntervalId: null,
    });
  },
}));

// Self-register for global store reset (logout, etc.)
registerStoreReset('codeMode', () => useCodeModeStore.getState().reset());
