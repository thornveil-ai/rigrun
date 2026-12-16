// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FINISH.md P0-540 -- code execution now says WHERE it ran, and says
 * "not known" when nobody said.
 *
 * WHAT WAS BROKEN. `/v1/codegen/execute` and every `codegen.*` SSE event have
 * carried a typed `isolation` on every branch since P0-352, and the server
 * emits a dedicated `codegen.isolation` event the instant a container fails to
 * start and the run falls back to the user's own machine. `useSendMessage.ts`
 * read NONE of it -- `grep isolation` over the renderer returned the Go source
 * and three test fixtures. So with Docker down a chat turn executed a Python
 * program outside any container and the only thing on screen was
 * "2 files generated".
 *
 * The event was registered in scripts/wiring-gate.mjs's EXPECTED_UNCONSUMED as
 * a debt whose own text set the terms: render it, or delete the event. This is
 * the render, and the exemption is removed in the same change.
 *
 * THE NULL CASE IS THE TRAP AND IT IS TESTED FIRST. An absent `isolation` is
 * an older backend, and it must render as NOT KNOWN. It must never fall
 * through a falsy check into either claim: "contained" would reassure a user
 * about a machine nothing measured, and "ran on this machine" would accuse a
 * server that never spoke.
 *
 * No network: `@/lib/api` is mocked wholesale, so nothing here reaches a
 * socket. The REAL codegenStore is used, because a double of the store is a
 * double of the thing under test.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act, render, screen, cleanup } from '@testing-library/react';

type Msg = Record<string, unknown> & { id: string };

const { apiFetch, streamOptions, storeState, messageBook } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  streamOptions: { current: null as Record<string, (...a: never[]) => void> | null },
  storeState: { current: {} as Record<string, unknown> },
  messageBook: { current: [] as Msg[] },
}));

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch,
    apiFetchRaw: vi.fn(async () => {
      throw new Error('no request may leave this test');
    }),
    getBackendUrlAsync: vi.fn().mockResolvedValue('http://127.0.0.1:8787'),
    getBackendUrl: vi.fn().mockReturnValue('http://127.0.0.1:8787'),
    getApiBaseLive: () => 'http://127.0.0.1:8787/api/v1',
    getToken: vi.fn().mockReturnValue('test-token'),
  };
});

vi.mock('@/stores/conversationStore', () => ({
  useConversationStore: Object.assign(
    vi.fn((sel?: (s: Record<string, unknown>) => unknown) =>
      sel ? sel(storeState.current) : storeState.current,
    ),
    {
      getState: () => storeState.current,
      setState: vi.fn((updater: (s: Record<string, unknown>) => Record<string, unknown>) => {
        const next = typeof updater === 'function' ? updater(storeState.current) : updater;
        if (next && Array.isArray((next as { messages?: Msg[] }).messages)) {
          messageBook.current = (next as { messages: Msg[] }).messages;
          storeState.current.messages = messageBook.current;
        }
      }),
    },
  ),
  updateMessagesForConv: vi.fn((_conv: string, updater: (m: Msg[]) => Msg[]) => {
    messageBook.current = updater(messageBook.current);
  }),
  getMessagesForConv: vi.fn(() => messageBook.current),
}));

vi.mock('@/features/chat/useStreamingChat', () => ({
  useStreamingChat: vi.fn((opts: Record<string, (...a: never[]) => void>) => {
    streamOptions.current = opts;
    return {
      streamingState: 'idle' as const,
      streamingContent: '',
      streamingModel: null,
      isSpeculative: false,
      reconnectAttempt: 0,
      reconnectMax: 3,
      sendMessage: vi.fn(),
      cancelStream: vi.fn(),
      cancelAll: vi.fn(),
    };
  }),
}));

function mockZustandStore(state: Record<string, unknown>) {
  return Object.assign(vi.fn(() => state), { getState: vi.fn(() => state), setState: vi.fn() });
}
vi.mock('@/stores/researchStore', () => ({
  useResearchStore: mockZustandStore({ phase: 'idle', setError: vi.fn(), reset: vi.fn() }),
}));
vi.mock('@/stores/contentPanelStore', () => ({
  useContentPanelStore: mockZustandStore({ open: vi.fn(), close: vi.fn() }),
}));
vi.mock('@/stores/artifactStore', () => ({ useArtifactStore: mockZustandStore({}) }));
vi.mock('@/stores/imagegenStore', () => ({ useImagegenStore: mockZustandStore({}) }));
vi.mock('@/stores/projectStore', () => ({
  useProjectStore: mockZustandStore({ activeProjectId: null, getProjectContext: vi.fn() }),
}));
vi.mock('@/stores/skillsStore', () => ({ useSkillsStore: mockZustandStore({ skills: [] }) }));
vi.mock('@rigrun/chat-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@rigrun/chat-engine')>();
  return { ...actual, getActivePath: vi.fn().mockReturnValue([]) };
});

import { useToolsStore } from '@/stores/toolsStore';
import { seedStore } from '@/stores/__tests__/support/seed-store';
import { useCodegenStore } from '@/stores/codegenStore';
import { useSendMessage } from '../useSendMessage';
import { CodegenMessageBlock } from '@/features/chat/components/codegen-message-block';

/** The assistant message as it stands in the store after the turn. */
function assistantCodegenMeta(): Record<string, unknown> {
  const m = messageBook.current.find((x) => x.role === 'assistant');
  const meta = (m?.metadata ?? {}) as Record<string, unknown>;
  return (meta.codegen ?? {}) as Record<string, unknown>;
}

/**
 * Drive the REAL onCodegenEvent arm of useSendMessage with a list of events.
 *
 * FINISH.md P0-950 — THIS COMMENT USED TO END "exactly as useStreamingChat
 * would", AND THAT WAS THE FALSE HALF. `@/features/chat/useStreamingChat` is
 * mocked wholesale above, so this drives the arm directly; the real router
 * forwarded four codegen events and `codegen.isolation` was not one of them, so
 * every case below passed against an arm nothing could reach. What is asserted
 * here — store, metadata, render — is still right and still worth pinning; what
 * it cannot see is the seam, and that is
 * features/chat/__tests__/p0-950-the-router-forwards-what-the-arm-handles.test.ts,
 * which mocks nothing between the socket and the callback.
 */
async function fireCodegen(events: Array<[string, Record<string, unknown>]>) {
  for (const [name, data] of events) {
    await act(async () => {
      streamOptions.current?.onCodegenEvent?.(name as never, data as never);
      await Promise.resolve();
    });
  }
}

async function runCodegen(events: Array<[string, Record<string, unknown>]>) {
  const { result } = renderHook(() => useSendMessage());
  await act(async () => {
    await result.current.sendMessage('make me a spreadsheet');
  });
  await fireCodegen(events);
}

describe('P0-540 - the product states where the code ran', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cleanup();
    messageBook.current = [];
    apiFetch.mockResolvedValue({ id: 'msg-persisted' });
    seedStore(useToolsStore, { isAgenticActive: false });
    useCodegenStore.getState().reset();
    storeState.current = {
      activeConversationId: 'conv-1',
      activeConversation: {
        id: 'conv-1',
        model: 'auto',
        root_id: 'root-1',
        classification: 'unclassified',
      },
      conversations: [{ id: 'conv-1', title: 'Chat', model: 'auto' }],
      messages: [],
      addMessage: vi.fn().mockResolvedValue({ id: 'msg-user-1' }),
      updateConversation: vi.fn(),
    };
  });

  // ---------------------------------------------------------------------
  // THE NULL CASE, FIRST.
  // ---------------------------------------------------------------------
  it('a backend that states no isolation produces NOT KNOWN, never "contained"', async () => {
    await runCodegen([
      ['codegen.start', { tool_use_id: 'cg-1', code_preview: 'print(1)' }],
      ['codegen.complete', { tool_use_id: 'cg-1', exit_code: 0, duration_ms: 12, files_count: 0 }],
    ]);

    expect(useCodegenStore.getState().isolation).toBeNull();
    // Absent, not written as a guess in either direction.
    expect(assistantCodegenMeta().isolation).toBeUndefined();

    render(<CodegenMessageBlock codegen={assistantCodegenMeta()} />);
    const line = screen.getByTestId('codegen-isolation');
    expect(line.getAttribute('data-isolation')).toBe('unknown');
    expect(line.textContent).toContain('not reported');
    // The two claims a falsy check would have produced.
    expect(line.textContent).not.toContain('inside a container');
    expect(line.textContent).not.toContain('directly on this machine');
  });

  it('an isolation value this build does not recognise is NOT KNOWN, not passed through', async () => {
    await runCodegen([
      ['codegen.start', { tool_use_id: 'cg-9', code_preview: 'print(1)', isolation: 'firecracker' }],
    ]);
    expect(useCodegenStore.getState().isolation).toBeNull();
  });

  // ---------------------------------------------------------------------
  // THE DOWNGRADE, WHILE THE CODE IS RUNNING.
  // ---------------------------------------------------------------------
  it('codegen.isolation records the downgrade the moment it is announced', async () => {
    const reason =
      'the container could not be started, so this code will run on this machine ' +
      'instead of inside a container, if the policy for its classification allows it';

    await runCodegen([
      ['codegen.start', { tool_use_id: 'cg-2', code_preview: 'print(1)', isolation: 'sandbox' }],
    ]);
    // Before the downgrade the server's intention stands, and nothing claims
    // the run was downgraded.
    expect(useCodegenStore.getState().isolation).toBe('sandbox');
    expect(useCodegenStore.getState().isolationDowngraded).toBe(false);

    // Fired against the SAME turn -- a second sendMessage would open a second
    // assistant message and the assertion below would read the wrong one.
    await fireCodegen([['codegen.isolation', { tool_use_id: 'cg-2', isolation: 'host', reason }]]);

    const s = useCodegenStore.getState();
    expect(s.isolation).toBe('host');
    expect(s.isolationDowngraded).toBe(true);
    expect(s.isolationReason).toBe(reason);

    // And it reached the persisted message, so a reload still says it.
    const meta = assistantCodegenMeta();
    expect(meta.isolation).toBe('host');
    expect(meta.isolation_downgraded).toBe(true);
    expect(meta.isolation_reason).toBe(reason);
  });

  it('a host run says so plainly on screen, with the server reason verbatim', () => {
    const reason = 'the container could not be started';
    render(
      <CodegenMessageBlock
        codegen={{
          tool_use_id: 'cg-3',
          phase: 'complete',
          exit_code: 0,
          isolation: 'host',
          isolation_downgraded: true,
          isolation_reason: reason,
        }}
      />,
    );
    const line = screen.getByTestId('codegen-isolation');
    expect(line.getAttribute('data-isolation')).toBe('host');
    expect(line.textContent).toContain('directly on this machine');
    expect(screen.getByTestId('codegen-isolation-downgraded').textContent).toContain(reason);
  });

  it('a sandboxed run says so, and does not claim a downgrade that did not happen', () => {
    render(
      <CodegenMessageBlock
        codegen={{ tool_use_id: 'cg-4', phase: 'complete', exit_code: 0, isolation: 'sandbox' }}
      />,
    );
    const line = screen.getByTestId('codegen-isolation');
    expect(line.getAttribute('data-isolation')).toBe('sandbox');
    expect(line.textContent).toContain('inside a container');
    expect(screen.queryByTestId('codegen-isolation-downgraded')).toBeNull();
  });

  it('a run that executed nothing says nothing about isolation', () => {
    // 'none' is a refusal, and the error line already carries the reason. A
    // sentence about where a run that did not happen would have happened is
    // noise, not disclosure.
    render(
      <CodegenMessageBlock
        codegen={{ tool_use_id: 'cg-5', phase: 'error', error: 'refused', isolation: 'none' }}
      />,
    );
    expect(screen.queryByTestId('codegen-isolation')).toBeNull();
  });
});
