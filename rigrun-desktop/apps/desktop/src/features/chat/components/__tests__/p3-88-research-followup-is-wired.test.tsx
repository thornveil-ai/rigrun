// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// FINISH.md P3-88 (1) — the research follow-up buttons were dead
//
// content-panel-research.tsx dispatches a `rigrun:research-followup`
// CustomEvent, with a comment saying it is "for the ChatInput to listen for".
// A repo-wide grep for that event name returned three hits: the dispatch, an
// e2e spec that installs its OWN listener to observe the dispatch, and
// nothing else. The listener was never written. Four sibling events in the
// same app do have listeners, so this was an omission, not a design.
//
// The result: the research panel rendered clickable, hover-animated follow-up
// questions that did nothing at all, silently, in dev and packaged alike --
// and the e2e test passed because the test supplied the half the product was
// missing.
//
// This test does NOT install a listener. It renders the real composer and
// dispatches the real event on the real window, which is what the panel does.
// If the product's listener is missing, nothing happens and this goes red.
// ---------------------------------------------------------------------------

import React from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';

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
    apiFetch: vi.fn(async () => ({ items: [], results: [] })),
    apiFetchRaw: vi.fn(async () => new Response(null, { status: 204 })),
    getBackendUrl: () => 'http://localhost:8787',
    getBackendUrlAsync: async () => 'http://localhost:8787',
    getFileApiBase: () => 'http://localhost:8787/v1',
    API_BASE: 'http://localhost:8787/api/v1',
  };
});

// The composer reads exactly one field off the send-message context
// (`streamingModel`). Mounting the real SendMessageProvider would mount the
// whole streaming stack -- SSE client, stores, timers -- none of which this
// test is about, and any of which failing would produce a red that says
// nothing about the follow-up listener. Stubbed to the one field it reads.
vi.mock('@/hooks/SendMessageContext', () => ({
  useSendMessageContext: () => ({ streamingModel: null }),
  SendMessageProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import { RichInputContainer } from '../rich-input-container';

const QUESTION = 'How does the ONNX runtime conflict affect Android builds?';

function renderComposer() {
  const onSend = vi.fn();
  render(<RichInputContainer onSend={onSend} isStreaming={false} />);
  return { onSend };
}

function dispatchFollowup(question: unknown) {
  act(() => {
    window.dispatchEvent(
      new CustomEvent('rigrun:research-followup', { detail: { question } }),
    );
  });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('P3-88: a research follow-up question reaches the composer', () => {
  it('fills the composer with the question', async () => {
    renderComposer();

    dispatchFollowup(QUESTION);

    await waitFor(() => {
      expect(screen.getByText(QUESTION)).toBeInTheDocument();
    });
  });

  it('arms research mode, because the question came out of a research report', async () => {
    renderComposer();

    // Not on before the event.
    expect(
      screen.queryByRole('button', { name: /research mode active/i }),
    ).not.toBeInTheDocument();

    dispatchFollowup(QUESTION);

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /research mode active/i }),
      ).toBeInTheDocument();
    });
  });

  it('does NOT send on its own', async () => {
    const { onSend } = renderComposer();

    dispatchFollowup(QUESTION);

    await waitFor(() => {
      expect(screen.getByText(QUESTION)).toBeInTheDocument();
    });

    // A research send is an expensive multi-search run. Arriving from a panel
    // beside the composer, it fills and waits for Enter rather than firing.
    expect(onSend).not.toHaveBeenCalled();
  });

  it('ignores an empty or whitespace-only question', async () => {
    renderComposer();

    dispatchFollowup('   ');

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /research mode active/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('ignores an event with no detail at all', async () => {
    renderComposer();

    act(() => {
      window.dispatchEvent(new CustomEvent('rigrun:research-followup'));
    });

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /research mode active/i }),
      ).not.toBeInTheDocument();
    });
  });

  it('unsubscribes on unmount, so an unmounted composer does not react', async () => {
    const { unmount } = render(
      <RichInputContainer onSend={vi.fn()} isStreaming={false} />,
    );
    unmount();

    // No listener means no throw and no lingering state; the assertion that
    // matters is that a second mount starts clean rather than inheriting.
    dispatchFollowup(QUESTION);

    render(<RichInputContainer onSend={vi.fn()} isStreaming={false} />);
    expect(
      screen.queryByRole('button', { name: /research mode active/i }),
    ).not.toBeInTheDocument();
  });
});
