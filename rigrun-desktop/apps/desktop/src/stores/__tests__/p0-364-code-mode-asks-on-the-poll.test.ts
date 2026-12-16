// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P0-364 — an "ask" tier that cannot ask
//
// Code Mode planned in 105 seconds and could never execute: DenyHighRiskCallback
// was the only permission callback on its executor, so a PermissionAsk tool was
// refused without anybody being asked.
//
// THE ROW SAYS "no UI that could grant it" AND THAT PART IS WRONG. The dialog
// exists, is complete, and is fed from toolsStore.pendingApproval. What was
// missing was the join between Code Mode and it — this repo's signature defect,
// and the fourth instance of it in this one feature (P1-7, P0-146, P0-240).
//
// The join is deliberately NOT a second dialog. The backend publishes the
// question on the status poll this store already runs, in the same wire shape as
// the chat SSE event, and this file pins the three properties that make that
// safe:
//
//   1. A question on the poll reaches the dialog's store.
//   2. Repeating the same question on the next poll does NOT re-raise it —
//      otherwise `requestedAt` resets and the countdown never reaches zero, on a
//      prompt the server has already stopped waiting for. P3-93 by a new route.
//   3. A question that stops appearing is withdrawn, and a Code Mode poll can
//      only ever withdraw ITS OWN question — never a chat ask sitting in the
//      same store slot.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setTokenAccessor, invalidateBearerTokenCache } from '@/lib/api';
import { useCodeModeStore } from '@/stores/codeModeStore';
import { useToolsStore } from '@/stores/toolsStore';

const ASK = {
  tool_call_id: 'codemode_abc123',
  tool_name: 'Bash',
  tool_input: { command: 'rm -rf /tmp/x' },
  runs_code_on_host: true,
  isolation: 'none (runs directly on this machine)',
  risk_level: 'Critical',
  timeout_seconds: 47,
  call_description: 'clear the scratch directory',
  always_allow_available: true,
};

function statusBody(extra: Record<string, unknown> = {}) {
  return {
    state: 'Executing',
    active: true,
    summary: 'Executing step 1 of 3',
    ...extra,
  };
}

function respond(body: Record<string, unknown>) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
}

describe('P0-364: the Code Mode status poll carries the tool-approval question', () => {
  beforeEach(() => {
    useCodeModeStore.getState().reset();
    useToolsStore.getState().reset();
    invalidateBearerTokenCache();
    setTokenAccessor(() => 'test-jwt-token');
    localStorage.setItem('rigrun_backend_url', 'http://127.0.0.1:8787');
  });

  afterEach(() => {
    setTokenAccessor(() => null);
    invalidateBearerTokenCache();
    localStorage.removeItem('rigrun_backend_url');
    useCodeModeStore.getState().reset();
    useToolsStore.getState().reset();
    vi.unstubAllGlobals();
  });

  it('puts the question in front of the user, with every field the decision needs', async () => {
    vi.stubGlobal('fetch', respond(statusBody({ pending_approval: ASK })));

    // Pre-fix: the status poll carried no such field and this stayed null
    // forever, because the backend refused the tool instead of asking about it.
    expect(useToolsStore.getState().pendingApproval).toBeNull();

    await useCodeModeStore.getState().fetchStatus();

    const pending = useToolsStore.getState().pendingApproval;
    expect(pending).not.toBeNull();
    expect(pending!.toolCallId).toBe('codemode_abc123');
    expect(pending!.toolName).toBe('Bash');
    expect(pending!.toolInput).toEqual({ command: 'rm -rf /tmp/x' });

    // P3-165 / P0-352: whether approving this runs code on THIS machine, and
    // what contains it, are the two facts the decision actually turns on.
    // Approving a host execution while believing it is sandboxed is the worst
    // outcome this prompt can produce.
    expect(pending!.runsCodeOnHost).toBe(true);
    expect(pending!.isolation).toBe('none (runs directly on this machine)');
    expect(pending!.riskLevel).toBe('Critical');

    // P3-93: the deadline comes from the server, as time remaining.
    expect(pending!.timeoutSeconds).toBe(47);

    // P0-364: the plan's own words for this call.
    expect(pending!.callDescription).toBe('clear the scratch directory');
    expect(pending!.alwaysAllowAvailable).toBe(true);
  });

  it('does not re-raise the same question on the next poll, so the countdown runs down', async () => {
    vi.stubGlobal('fetch', respond(statusBody({ pending_approval: ASK })));

    await useCodeModeStore.getState().fetchStatus();
    const firstRequestedAt = useToolsStore.getState().pendingApproval!.requestedAt;

    // Two more polls carrying the identical question — which is what a
    // two-second poll against a sixty-second window actually produces.
    await new Promise((r) => setTimeout(r, 12));
    await useCodeModeStore.getState().fetchStatus();
    await useCodeModeStore.getState().fetchStatus();

    const after = useToolsStore.getState().pendingApproval!;
    expect(after.toolCallId).toBe('codemode_abc123');
    // If this drifts forward, the countdown restarts on every tick and the
    // dialog will still read "47s left" after the server has given up.
    expect(after.requestedAt).toBe(firstRequestedAt);
  });

  it('withdraws the question when the backend stops waiting on it', async () => {
    vi.stubGlobal('fetch', respond(statusBody({ pending_approval: ASK })));
    await useCodeModeStore.getState().fetchStatus();
    expect(useToolsStore.getState().pendingApproval).not.toBeNull();

    // The window closed, or the run was cancelled: the field is simply absent.
    // Absence IS a claim on this field — the server computes it on every
    // response — which is what makes it safe to dismiss on.
    vi.stubGlobal('fetch', respond(statusBody()));
    await useCodeModeStore.getState().fetchStatus();

    expect(useToolsStore.getState().pendingApproval).toBeNull();
  });

  it('never withdraws a question it did not raise', async () => {
    // A chat agentic run raises its own approval over SSE, into the same slot.
    useToolsStore.getState().requestApproval({
      tool_call_id: 'call_0_0',
      tool_name: 'Write',
      tool_input: { file_path: '/tmp/chat.txt' },
    });

    // A Code Mode poll that has nothing pending must not clear it. Before the
    // call-ID scoping this was a blanket `pendingApproval: null` away from
    // silently dismissing a live chat prompt every two seconds.
    vi.stubGlobal('fetch', respond(statusBody({ state: 'Idle', active: true })));
    await useCodeModeStore.getState().fetchStatus();

    expect(useToolsStore.getState().pendingApproval?.toolCallId).toBe('call_0_0');
  });

  it('forgets what it surfaced on reset, so the next run can ask again', async () => {
    vi.stubGlobal('fetch', respond(statusBody({ pending_approval: ASK })));
    await useCodeModeStore.getState().fetchStatus();
    expect(useToolsStore.getState().pendingApproval).not.toBeNull();

    // Logout resets every store. If the module-level "currently showing" marker
    // survived, a later run raising the SAME call ID would be treated as already
    // shown and never reach the user.
    useCodeModeStore.getState().reset();
    useToolsStore.getState().reset();

    await useCodeModeStore.getState().fetchStatus();
    expect(useToolsStore.getState().pendingApproval?.toolCallId).toBe('codemode_abc123');
  });
});
