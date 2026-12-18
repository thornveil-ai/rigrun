// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-950 — the case arm is REACHED, not merely present.
 *
 * WHAT WAS BROKEN
 * ---------------
 * `useSendMessage.ts` carries a complete `case 'codegen.isolation'` arm: it
 * records the downgrade on the codegen store, writes `isolation_downgraded`
 * onto the persisted message metadata, and `codegen-message-block.tsx` renders
 * it. `useStreamingChat.ts` — the ONE router between the wire and that arm —
 * forwarded exactly four codegen events, and `codegen.isolation` was not one of
 * them. The arm could not run.
 *
 * That event is the notice the server emits (codegen_handler.go) at the instant
 * `CreateSandbox` fails and generated code falls back to the HOST machine. It
 * is sent while the code is running, precisely so the user can stop it. With
 * the forwarding missing, the block kept saying "sandbox" and the user learned
 * where their code had run at `codegen.complete` — after it had run.
 *
 * `tool_always_allow_granted` (agentic_handlers.go, both the local and the
 * cloud loop) is the same shape through the same router.
 *
 * WHY THIS FILE EXISTS WHEN P0-540 ALREADY "COVERED" THE ISOLATION ARM
 * --------------------------------------------------------------------
 * `hooks/__tests__/p0-540-code-execution-says-where-it-ran.test.tsx` mocks
 * `@/features/chat/useStreamingChat` wholesale and invokes
 * `streamOptions.current.onCodegenEvent('codegen.isolation', ...)` directly,
 * under a comment reading "exactly as useStreamingChat would". useStreamingChat
 * would NOT — that was the defect, and the mock is what hid it. That test is
 * still right about everything downstream of the callback; it simply cannot see
 * the seam that was broken.
 *
 * So NOTHING between the socket and the callback is mocked here. Real
 * `StreamMultiplexer`, real `SSEClient`, real `adaptOpenAIEvent`, real
 * `handleSSEEvent`. The only stub is `fetch`, which hands back the exact wire
 * bytes the Go handler writes. If a future edit drops a name from the router's
 * case list again, the bytes still arrive and the assertion still fails.
 *
 * SAFETY
 * ------
 * A developer's live backend may hold :8787. `fetch` is replaced with a
 * recorder; no request leaves the process, and the URLs it saw are asserted, so
 * a request that bypassed the stub shows up as a missing record rather than as
 * a pass.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useStreamingChat } from '../useStreamingChat';

const MESSAGES = [{ role: 'user' as const, content: 'run this', id: 'm1', timestamp: 0 }];

let recordedUrls: string[] = [];

/** `event: <name>\ndata: <json>\n\n` — the bytes streaming.SSEWriter writes. */
function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A fetch that replays a fixed SSE script and then closes the stream. */
function installScriptedFetch(script: string[]) {
  recordedUrls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      recordedUrls.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of script) controller.enqueue(enc.encode(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      );
    }),
  );
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('the SSE router forwards every event the downstream arm handles (P0-950)', () => {
  it('codegen.isolation reaches onCodegenEvent, and reaches it BEFORE codegen.complete', async () => {
    // The exact sequence codegen_handler.go writes when CreateSandbox fails:
    // start says "sandbox", the downgrade notice says "host" WITH the reason,
    // and only then does the run complete.
    installScriptedFetch([
      frame('codegen.start', { tool_use_id: 'cg-1', isolation: 'sandbox', code_preview: 'x=1' }),
      frame('codegen.isolation', {
        tool_use_id: 'cg-1',
        isolation: 'host',
        reason: 'the container could not be started',
      }),
      frame('codegen.complete', { tool_use_id: 'cg-1', isolation: 'host', exit_code: 0 }),
      'data: [DONE]\n\n',
    ]);

    const seen: Array<{ name: string; data: Record<string, unknown> }> = [];
    const { result } = renderHook(() =>
      useStreamingChat({
        apiUrl: '',
        onCodegenEvent: (name: string, data: unknown) =>
          seen.push({ name, data: data as Record<string, unknown> }),
      }),
    );

    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model');
    });

    // NON-VACUITY FIRST. If the harness delivered nothing at all — a broken
    // stub, a parser change, a hook that never connected — every assertion
    // below would be vacuously true in the direction of "no finding". The
    // control event is the one that was ALREADY forwarded before this fix, so
    // its absence means the test lost its subject, not that the fix regressed.
    await waitFor(() => expect(seen.map((e) => e.name)).toContain('codegen.start'));

    const names = seen.map((e) => e.name);
    expect(
      names,
      'codegen.isolation never reached the codegen handler — the router at ' +
        'useStreamingChat.ts dropped it, which is P0-950 exactly',
    ).toContain('codegen.isolation');

    // The user consequence, asserted as an ORDER and not just a delivery: the
    // whole point of this event is that it lands while the code is still
    // running. Arriving at or after codegen.complete is the defect with the
    // event delivered.
    const iIsolation = names.indexOf('codegen.isolation');
    const iComplete = names.indexOf('codegen.complete');
    expect(iComplete, 'codegen.complete never arrived').toBeGreaterThanOrEqual(0);
    expect(
      iIsolation,
      'the downgrade notice arrived no earlier than completion — the user could not have stopped it',
    ).toBeLessThan(iComplete);

    // The payload the arm reads, not merely the name.
    const isolation = seen[iIsolation].data;
    expect(isolation.isolation).toBe('host');
    expect(isolation.tool_use_id).toBe('cg-1');
    expect(String(isolation.reason)).toContain('container could not be started');

    expect(recordedUrls.length, 'a request bypassed the stubbed fetch').toBeGreaterThan(0);
  });

  it('tool_always_allow_granted reaches onToolEvent', async () => {
    installScriptedFetch([
      frame('tool_use', { tool_call_id: 'tc-1', tool_name: 'bash' }),
      frame('tool_always_allow_granted', {
        tool_name: 'bash',
        session_id: 'sess-1',
        tool_call_id: 'tc-1',
        granted_at: '2026-09-18T00:00:00Z',
        expires_at: '2026-09-18T01:00:00Z',
      }),
      'data: [DONE]\n\n',
    ]);

    const seen: Array<{ name: string; data: Record<string, unknown> }> = [];
    const { result } = renderHook(() =>
      useStreamingChat({
        apiUrl: '',
        onToolEvent: (name: string, data: unknown) =>
          seen.push({ name, data: data as Record<string, unknown> }),
      }),
    );

    await act(async () => {
      await result.current.sendMessage(MESSAGES, 'test-model');
    });

    // Non-vacuity: tool_use was forwarded before this fix and must still be.
    await waitFor(() => expect(seen.map((e) => e.name)).toContain('tool_use'));

    expect(
      seen.map((e) => e.name),
      'tool_always_allow_granted never reached the tool handler — useSendMessage records the ' +
        'grant so AgenticProgress can offer a Revoke, and the router dropped it',
    ).toContain('tool_always_allow_granted');

    const grant = seen.find((e) => e.name === 'tool_always_allow_granted')!.data;
    expect(grant.tool_name).toBe('bash');
    expect(grant.expires_at).toBe('2026-09-18T01:00:00Z');

    expect(recordedUrls.length, 'a request bypassed the stubbed fetch').toBeGreaterThan(0);
  });
});
